pub mod bundle;
pub mod helper;
pub mod profile;
pub mod secret;

use crate::db::Database;
use crate::models::{
    VpnBinaryInfo, VpnConnection, VpnDiagnostics, VpnEditPayload, VpnHelperStatus, VpnInput,
    VpnLogLinePayload, VpnTrafficUpdate,
};
use bundle::VpnBundle;
use profile::{cidr, overlaps, prepare_profile, TunnelMetricsState};
use regex::Regex;
use rusqlite::params;
use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use tauri::{AppHandle, Emitter, Manager};
use tokio::sync::{mpsc, watch};

pub const EVENT_VPN_STATE_CHANGED: &str = "doraemon://vpn-state-changed";
const EVENT_VPN_TRAFFIC: &str = "doraemon://vpn-traffic";
pub const EVENT_VPN_LOG_LINE: &str = "doraemon://vpn-log-line";
const MAX_LOG_LINES: usize = 500;
const MAX_LOG_LINE_CHARS: usize = 3000;
#[cfg(target_os = "macos")]
const MAX_IPC_LINE_BYTES: usize = 1024 * 1024;

#[cfg(target_os = "macos")]
async fn read_line_capped<R: tokio::io::AsyncBufRead + Unpin>(
    reader: &mut R,
    buf: &mut Vec<u8>,
    max_bytes: usize,
) -> std::io::Result<usize> {
    use tokio::io::{AsyncBufReadExt, AsyncReadExt};
    reader.take((max_bytes + 1) as u64).read_until(b'\n', buf).await
}

#[cfg(target_os = "macos")]
const SOURCE_BINARIES: &[&str] = &[
    "/opt/homebrew/sbin/openvpn",
    "/opt/homebrew/bin/openvpn",
    "/usr/local/sbin/openvpn",
    "/usr/local/bin/openvpn",
];

#[derive(Debug, Clone)]
pub struct VpnProfileRecord {
    pub id: String,
    pub name: String,
    pub routes: Vec<String>,
    pub auto_reconnect: bool,
    pub auto_connect: bool,
    pub warnings: Vec<String>,
    pub updated_at: i64,
}

#[cfg(target_os = "macos")]
extern "C" {
    fn getuid() -> u32;
    fn kill(pid: i32, sig: i32) -> i32;
}

#[cfg(target_os = "macos")]
const SIGTERM_NUM: i32 = 15;

async fn wait_watch_true(rx: &mut watch::Receiver<bool>) {
    if *rx.borrow_and_update() {
        return;
    }
    while rx.changed().await.is_ok() {
        if *rx.borrow_and_update() {
            return;
        }
    }
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn is_trusted_mgmt_peer_uid(uid: u32) -> bool {
    uid == 0
}

// shortcut: 未安装 root helper 时直接以管理员权限执行 Homebrew OpenVPN，源二进制在校验后存在 TOCTOU 窗口且会加载用户可写的 Homebrew dylib；正式发布或高安全环境应要求安装 root helper（独立复制并重签 OpenVPN 与 dylib）后再连接。
#[cfg(target_os = "macos")]
fn build_privileged_openvpn_command(
    user_cfg: &std::path::Path,
    cfg_sha: &str,
    expected_uid: u32,
    resolved_bin: &std::path::Path,
    bin_sha: &str,
) -> String {
    let q_src = helper::shell_quote(&user_cfg.to_string_lossy());
    let q_cfg_sha = helper::shell_quote(cfg_sha);
    let q_bin = helper::shell_quote(&resolved_bin.to_string_lossy());
    let q_bin_sha = helper::shell_quote(bin_sha);
    format!(
        "umask 077; \
src={q_src}; \
bin={q_bin}; \
[ ! -L \"$src\" ] && [ -f \"$src\" ] && [ \"$(/usr/bin/stat -f %u -- \"$src\")\" = \"{expected_uid}\" ] || {{ echo '临时配置文件校验失败' >&2; exit 1; }}; \
rdir=$(/usr/bin/mktemp -d /private/var/run/doraemon-vpn.XXXXXX) || {{ echo '无法创建临时目录' >&2; exit 1; }}; \
cleanup() {{ /bin/rm -rf -- \"$rdir\" \"$src\"; }}; \
trap cleanup EXIT; \
/bin/chmod 700 \"$rdir\"; \
/bin/cp -- \"$src\" \"$rdir/c.ovpn\" || exit 1; \
/bin/chmod 600 \"$rdir/c.ovpn\"; \
/bin/rm -f -- \"$src\"; \
[ \"$(/usr/bin/shasum -a 256 -- \"$rdir/c.ovpn\" | /usr/bin/awk '{{print $1}}')\" = {q_cfg_sha} ] || {{ echo '临时配置 SHA-256 校验失败，可能已被篡改' >&2; exit 1; }}; \
[ ! -L \"$bin\" ] && [ -f \"$bin\" ] && [ \"$(/usr/bin/shasum -a 256 -- \"$bin\" | /usr/bin/awk '{{print $1}}')\" = {q_bin_sha} ] || {{ echo 'OpenVPN 二进制 SHA-256 校验失败，可能已被篡改' >&2; exit 1; }}; \
OPENSSL_CONF=/dev/null OPENSSL_MODULES=/nonexistent OPENSSL_ENGINES=/nonexistent \"$bin\" --config \"$rdir/c.ovpn\" --errors-to-stderr </dev/null >/dev/null & \
pid=$!; \
trap '/bin/kill -TERM \"$pid\" 2>/dev/null; wait \"$pid\" 2>/dev/null; cleanup; exit 143' INT TERM; \
wait \"$pid\""
    )
}

#[derive(Default)]
struct VpnSession {
    generation: u64,
    active: bool,
    cancel: bool,
    failed_stop: bool,
    route_conflict: bool,
    metrics: TunnelMetricsState,
    published_sample_count: u64,
    published_log_count: usize,
    error: String,
    disconnected_at: Option<i64>,
    logs: VecDeque<String>,
    config_routes: Vec<String>,
    discovered_routes: Vec<String>,
    #[cfg_attr(not(target_os = "macos"), allow(dead_code))]
    route_table: String,
    mgmt_tx: Option<mpsc::UnboundedSender<String>>,
    kill_tx: Option<watch::Sender<bool>>,
    force_kill_tx: Option<watch::Sender<bool>>,
    ready_rx: Option<watch::Receiver<bool>>,
    done_rx: Option<watch::Receiver<bool>>,
    #[cfg_attr(not(target_os = "macos"), allow(dead_code))]
    temp_dir: Option<std::path::PathBuf>,
    #[cfg_attr(not(target_os = "macos"), allow(dead_code))]
    child_pid: Option<u32>,
}

impl VpnSession {
    fn idle() -> Self {
        Self {
            metrics: TunnelMetricsState {
                status: "disconnected".to_string(),
                ..Default::default()
            },
            ..Default::default()
        }
    }

    fn take_traffic_update(&mut self, id: &str) -> Option<VpnTrafficUpdate> {
        let metrics = &self.metrics;
        let log_count = self.logs.len();
        if metrics.sample_count == self.published_sample_count
            && log_count == self.published_log_count
        {
            return None;
        }

        let new_sample_count = (metrics.sample_count - self.published_sample_count)
            .min(metrics.history.len() as u64) as usize;
        self.published_sample_count = metrics.sample_count;
        self.published_log_count = log_count;
        Some(VpnTrafficUpdate {
            id: id.to_owned(),
            traffic_session: self.generation,
            sample_count: metrics.sample_count,
            received: metrics.received,
            sent: metrics.sent,
            upload: metrics.upload,
            download: metrics.download,
            log_count,
            samples: metrics.history[metrics.history.len() - new_sample_count..].to_vec(),
        })
    }
}

pub struct VpnRuntime {
    sessions: Mutex<HashMap<String, VpnSession>>,
    log_subscriptions: Mutex<HashSet<String>>,
    ticker_running: AtomicBool,
    pending_visibility_sync: AtomicBool,
    #[cfg_attr(not(target_os = "macos"), allow(dead_code))]
    next_generation: AtomicU64,
}

impl Default for VpnRuntime {
    fn default() -> Self {
        Self::new()
    }
}

impl VpnRuntime {
    pub fn new() -> Self {
        Self {
            sessions: Mutex::new(HashMap::new()),
            log_subscriptions: Mutex::new(HashSet::new()),
            ticker_running: AtomicBool::new(false),
            pending_visibility_sync: AtomicBool::new(false),
            next_generation: AtomicU64::new(1),
        }
    }

    pub fn has_active_sessions(&self) -> bool {
        self.sessions
            .lock()
            .map(|map| map.values().any(|s| s.active))
            .unwrap_or(false)
    }

    /// Synchronously closes all active tunnels during app exit.
    pub fn shutdown(&self) {
        let mut pids: Vec<u32> = Vec::new();
        let mut temp_dirs: Vec<std::path::PathBuf> = Vec::new();
        if let Ok(mut map) = self.sessions.lock() {
            for s in map.values_mut() {
                if !s.active {
                    continue;
                }
                s.cancel = true;
                s.metrics.status = "stopping".to_string();
                if let Some(tx) = s.mgmt_tx.take() {
                    let _ = tx.send("signal SIGTERM\n".to_string());
                }
                if let Some(tx) = s.kill_tx.as_ref() {
                    let _ = tx.send(true);
                }
                if let Some(tx) = s.force_kill_tx.as_ref() {
                    let _ = tx.send(true);
                }
                if let Some(pid) = s.child_pid.take() {
                    pids.push(pid);
                }
                if let Some(dir) = s.temp_dir.take() {
                    temp_dirs.push(dir);
                }
                s.active = false;
            }
        }
        #[cfg(unix)]
        for pid in pids {
            let _ = std::process::Command::new("/bin/kill")
                .args(["-TERM", &pid.to_string()])
                .output();
        }
        #[cfg(not(unix))]
        let _ = pids;

        if !temp_dirs.is_empty() {
            // Give OpenVPN a brief moment to receive SIGTERM via management-client close.
            std::thread::sleep(std::time::Duration::from_millis(120));
            for dir in temp_dirs {
                let _ = std::fs::remove_dir_all(dir);
            }
        }
    }

    pub fn flush_if_visible(&self, app: &AppHandle, db: &Database) {
        if !self.pending_visibility_sync.load(Ordering::Relaxed) && !self.has_active_sessions() {
            return;
        }
        if !is_main_window_visible(app) {
            return;
        }
        self.pending_visibility_sync.store(false, Ordering::Relaxed);
        let list = self.list_vpns(db, false);
        let _ = app.emit_to("main", EVENT_VPN_STATE_CHANGED, list);
    }

    pub fn emit_state(&self, app: &AppHandle, db: &Database, include_logs: bool) {
        self.ensure_traffic_ticker(app);
        if !is_main_window_visible(app) {
            self.pending_visibility_sync.store(true, Ordering::Relaxed);
            return;
        }
        self.pending_visibility_sync.store(false, Ordering::Relaxed);
        let list = self.list_vpns(db, include_logs);
        let _ = app.emit_to("main", EVENT_VPN_STATE_CHANGED, list);
    }

    fn ensure_traffic_ticker(&self, app: &AppHandle) {
        if !self.has_active_sessions() {
            return;
        }
        if self
            .ticker_running
            .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .is_err()
        {
            return;
        }
        let handle = app.clone();
        tauri::async_runtime::spawn(async move {
            let mut interval = tokio::time::interval(std::time::Duration::from_secs(1));
            interval.tick().await; // skip immediate tick
            loop {
                interval.tick().await;
                let state = handle.state::<crate::db::AppState>();
                if !state.vpn_runtime.has_active_sessions() {
                    state.vpn_runtime.ticker_running.store(false, Ordering::SeqCst);
                    // Guard against a session becoming active right between the check and store.
                    if state.vpn_runtime.has_active_sessions()
                        && state
                            .vpn_runtime
                            .ticker_running
                            .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
                            .is_ok()
                    {
                        continue;
                    }
                    break;
                }
                if !state.main_window_visible.load(Ordering::Relaxed) {
                    state
                        .vpn_runtime
                        .pending_visibility_sync
                        .store(true, Ordering::Relaxed);
                    continue;
                }
                let runtime = &state.vpn_runtime;
                if runtime.pending_visibility_sync.swap(false, Ordering::Relaxed) {
                    let list = runtime.list_vpns(&state.db, false);
                    let _ = handle.emit_to("main", EVENT_VPN_STATE_CHANGED, list);
                }
                let updates: Vec<_> = runtime
                    .sessions
                    .lock()
                    .map(|mut sessions| {
                        sessions
                            .iter_mut()
                            .filter(|(_, session)| session.active)
                            .filter_map(|(id, session)| session.take_traffic_update(id))
                            .collect()
                    })
                    .unwrap_or_default();
                if !updates.is_empty()
                    && handle.emit_to("main", EVENT_VPN_TRAFFIC, updates).is_err()
                {
                    runtime.pending_visibility_sync.store(true, Ordering::Relaxed);
                }
            }
        });
    }

    pub fn subscribe_logs(&self, id: Option<&str>) -> Vec<String> {
        let key = id.unwrap_or("*").to_string();
        if let Ok(mut subs) = self.log_subscriptions.lock() {
            subs.insert(key);
        }
        match id {
            Some(vpn_id) if !vpn_id.is_empty() => self.get_logs(vpn_id),
            _ => Vec::new(),
        }
    }

    pub fn unsubscribe_logs(&self, id: Option<&str>) -> bool {
        let Ok(mut subs) = self.log_subscriptions.lock() else {
            return false;
        };
        match id {
            Some(vpn_id) if !vpn_id.is_empty() => subs.remove(vpn_id),
            _ => {
                let had = !subs.is_empty();
                subs.clear();
                had
            }
        }
    }

    pub fn get_logs(&self, id: &str) -> Vec<String> {
        self.sessions
            .lock()
            .ok()
            .and_then(|map| map.get(id).map(|s| s.logs.iter().cloned().collect()))
            .unwrap_or_default()
    }

    #[cfg_attr(not(target_os = "macos"), allow(dead_code))]
    fn append_log_gen(&self, app: &AppHandle, vpn_id: &str, generation: u64, raw_line: &str) {
        let Some(entry) = format_sanitized_log_line(raw_line) else {
            return;
        };
        let log_count = {
            let Ok(mut map) = self.sessions.lock() else {
                return;
            };
            let Some(session) = map.get_mut(vpn_id) else {
                return;
            };
            if session.generation != generation {
                return;
            }
            while session.logs.len() >= MAX_LOG_LINES {
                session.logs.pop_front();
            }
            session.logs.push_back(entry.clone());
            session.logs.len()
        };
        let subscribed = self
            .log_subscriptions
            .lock()
            .map(|subs| subs.contains("*") || subs.contains(vpn_id))
            .unwrap_or(false);
        if subscribed {
            let _ = app.emit_to(
                "main",
                EVENT_VPN_LOG_LINE,
                VpnLogLinePayload {
                    id: vpn_id.to_string(),
                    line: entry,
                    log_count,
                },
            );
        }
    }

    pub fn list_vpns(&self, db: &Database, include_logs: bool) -> Vec<VpnConnection> {
        let records = load_profiles(db).unwrap_or_default();
        let sessions = self.sessions.lock().ok();
        let fallback = VpnSession::idle();
        records
            .into_iter()
            .map(|p| {
                let s = sessions
                    .as_ref()
                    .and_then(|m| m.get(&p.id))
                    .unwrap_or(&fallback);
                let status = if s.metrics.status.is_empty() {
                    "disconnected".to_string()
                } else {
                    s.metrics.status.clone()
                };
                VpnConnection {
                    id: p.id,
                    name: p.name,
                    routes: if s.config_routes.is_empty() {
                        p.routes
                    } else {
                        s.config_routes.clone()
                    },
                    auto_reconnect: p.auto_reconnect,
                    auto_connect: p.auto_connect,
                    status,
                    phase: s.metrics.phase.clone(),
                    detail: s.metrics.detail.clone(),
                    error: s.error.clone(),
                    received: s.metrics.received,
                    sent: s.metrics.sent,
                    upload: s.metrics.upload,
                    download: s.metrics.download,
                    connected_at: s.metrics.connected_at,
                    disconnected_at: s.disconnected_at,
                    warnings: p.warnings,
                    logs: if include_logs {
                        Some(s.logs.iter().cloned().collect())
                    } else {
                        None
                    },
                    log_count: s.logs.len(),
                    discovered_routes: s.discovered_routes.clone(),
                    traffic_session: s.generation,
                    sample_count: s.metrics.sample_count,
                    history: s.metrics.history.clone(),
                }
            })
            .collect()
    }

    pub fn save_vpn(
        &self,
        app: &AppHandle,
        db: &Database,
        input: VpnInput,
    ) -> Result<VpnConnection, String> {
        let name_trimmed = input.name.trim();
        if name_trimmed.is_empty() || input.name.chars().count() > 80 {
            return Err("请填写 VPN 名称（最多 80 字）".to_string());
        }
        let existing = match input.id.as_deref().filter(|id| !id.is_empty()) {
            Some(id) => {
                let rec = load_profile_by_id(db, id)?
                    .ok_or_else(|| "VPN 不存在".to_string())?;
                if self.is_active(id) {
                    return Err("请先断开再编辑".to_string());
                }
                Some(rec)
            }
            None => None,
        };

        let id = existing
            .as_ref()
            .map(|r| r.id.clone())
            .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
        let previous = if existing.is_some() {
            Some(load_decrypted_bundle(db, &id)?)
        } else {
            None
        };

        let files = input.files.unwrap_or_else(|| {
            previous
                .as_ref()
                .map(|b| b.files.clone())
                .unwrap_or_default()
        });
        let username = match input.username {
            Some(u) => u,
            None => previous
                .as_ref()
                .map(|b| b.username.clone())
                .unwrap_or_default(),
        };
        let password = match input.password {
            Some(p) if !p.is_empty() => p,
            _ => previous
                .as_ref()
                .map(|b| b.password.clone())
                .unwrap_or_default(),
        };

        let bundle = VpnBundle {
            files,
            username,
            password,
        };
        let prepared = prepare_profile(&bundle)?;

        let bundle_json = serde_json::to_string(&bundle).map_err(|e| e.to_string())?;
        let encrypted = secret::encrypt_local(&db.data_dir, &bundle_json)?;

        let now = chrono::Utc::now().timestamp_millis();
        let auto_connect = input.auto_connect.unwrap_or_else(|| {
            existing.as_ref().map(|r| r.auto_connect).unwrap_or(true)
        });
        let routes_json = serde_json::to_string(&prepared.routes).map_err(|e| e.to_string())?;
        let warnings_json = serde_json::to_string(&prepared.warnings).map_err(|e| e.to_string())?;

        {
            let conn = db.conn.lock().map_err(|e| e.to_string())?;
            conn.execute(
                "INSERT INTO vpn_profiles (id, name, routes_json, auto_reconnect, auto_connect, warnings_json, encrypted_bundle, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
                 ON CONFLICT(id) DO UPDATE SET
                   name = excluded.name,
                   routes_json = excluded.routes_json,
                   auto_reconnect = excluded.auto_reconnect,
                   auto_connect = excluded.auto_connect,
                   warnings_json = excluded.warnings_json,
                   encrypted_bundle = excluded.encrypted_bundle,
                   updated_at = excluded.updated_at",
                params![
                    id,
                    name_trimmed,
                    routes_json,
                    if input.auto_reconnect { 1i64 } else { 0i64 },
                    if auto_connect { 1i64 } else { 0i64 },
                    warnings_json,
                    encrypted,
                    now,
                ],
            )
            .map_err(|e| format!("保存 VPN 配置失败: {e}"))?;
        }

        self.emit_state(app, db, false);
        self.list_vpns(db, false)
            .into_iter()
            .find(|v| v.id == id)
            .ok_or_else(|| "保存 VPN 配置后未能读取记录".to_string())
    }

    pub fn set_auto_connect(
        &self,
        app: &AppHandle,
        db: &Database,
        id: &str,
        auto_connect: bool,
    ) -> Result<VpnConnection, String> {
        let now = chrono::Utc::now().timestamp_millis();
        let affected = {
            let conn = db.conn.lock().map_err(|e| e.to_string())?;
            conn.execute(
                "UPDATE vpn_profiles SET auto_connect = ?1, updated_at = ?2 WHERE id = ?3",
                params![if auto_connect { 1i64 } else { 0i64 }, now, id],
            )
            .map_err(|e| format!("更新自动连接设置失败: {e}"))?
        };
        if affected == 0 {
            return Err("VPN 不存在".to_string());
        }
        self.emit_state(app, db, false);
        self.list_vpns(db, false)
            .into_iter()
            .find(|v| v.id == id)
            .ok_or_else(|| "VPN 不存在".to_string())
    }

    pub fn get_edit_payload(&self, db: &Database, id: &str) -> Result<Option<VpnEditPayload>, String> {
        if load_profile_by_id(db, id)?.is_none() {
            return Ok(None);
        }
        let bundle = load_decrypted_bundle(db, id)?;
        Ok(Some(VpnEditPayload {
            files: bundle.files,
            username: bundle.username,
        }))
    }

    pub async fn delete_vpn(
        self: &Arc<Self>,
        app: &AppHandle,
        db: &Arc<Database>,
        id: &str,
    ) -> Result<(), String> {
        self.stop_vpn(app, db, id, false).await;
        if self.is_active(id) {
            return Err("VPN 仍在停止中".to_string());
        }
        let db_del = Arc::clone(db);
        let id_del = id.to_string();
        tokio::task::spawn_blocking(move || {
            let conn = db_del.conn.lock().map_err(|e| e.to_string())?;
            conn.execute("DELETE FROM vpn_profiles WHERE id = ?1", params![id_del])
                .map_err(|e| format!("删除 VPN 配置失败: {e}"))?;
            Ok::<(), String>(())
        })
        .await
        .map_err(|e| format!("删除 VPN 配置任务异常: {e}"))??;
        if let Ok(mut map) = self.sessions.lock() {
            map.remove(id);
        }
        self.emit_state(app, db, false);
        Ok(())
    }

    fn is_active(&self, id: &str) -> bool {
        self.sessions
            .lock()
            .map(|m| m.get(id).map(|s| s.active).unwrap_or(false))
            .unwrap_or(false)
    }

    fn is_active_gen(&self, id: &str, generation: u64) -> bool {
        self.sessions
            .lock()
            .map(|m| {
                m.get(id)
                    .map(|s| s.active && s.generation == generation)
                    .unwrap_or(false)
            })
            .unwrap_or(false)
    }

    #[cfg(not(target_os = "macos"))]
    pub async fn start_vpn(
        self: &Arc<Self>,
        _app: &AppHandle,
        _db: &Arc<Database>,
        _id: &str,
    ) -> Result<(), String> {
        Err("本机 VPN 仅支持 macOS".to_string())
    }

    #[cfg(target_os = "macos")]
    pub async fn start_vpn(
        self: &Arc<Self>,
        app: &AppHandle,
        db: &Arc<Database>,
        id: &str,
    ) -> Result<(), String> {
        use std::io::Write;
        use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt, PermissionsExt};
        use std::process::Stdio;
        use tokio::io::{AsyncReadExt, AsyncWriteExt, BufReader};
        use tokio::net::UnixListener;

        let db_for_rec = Arc::clone(db);
        let id_for_rec = id.to_string();
        let profile_rec = tokio::task::spawn_blocking(move || load_profile_by_id(&db_for_rec, &id_for_rec))
            .await
            .map_err(|e| format!("读取 VPN 配置任务异常: {e}"))??
            .ok_or_else(|| "VPN 不存在".to_string())?;

        let session_gen = self.next_generation.fetch_add(1, Ordering::Relaxed);
        let (ready_tx, ready_rx) = watch::channel(false);
        let (done_tx, done_rx) = watch::channel(false);
        let (kill_tx, kill_rx) = watch::channel(false);
        let (force_kill_tx, force_kill_rx) = watch::channel(false);

        // Reserve synchronously so concurrent connect-all / IPC calls cannot launch duplicates.
        {
            let mut map = self.sessions.lock().map_err(|e| e.to_string())?;
            if map.get(id).map(|s| s.active).unwrap_or(false) {
                return Ok(());
            }
            let mut s = VpnSession::idle();
            s.generation = session_gen;
            s.active = true;
            s.metrics.status = "connecting".to_string();
            s.ready_rx = Some(ready_rx);
            s.done_rx = Some(done_rx.clone());
            s.kill_tx = Some(kill_tx.clone());
            s.force_kill_tx = Some(force_kill_tx.clone());
            map.insert(id.to_string(), s);
        }
        self.emit_state(app, db, false);

        struct ReadyGuard<'a> {
            runtime: &'a Arc<VpnRuntime>,
            app: &'a AppHandle,
            db: &'a Database,
            id: String,
            generation: u64,
            ready_tx: watch::Sender<bool>,
            done_tx: Option<watch::Sender<bool>>,
            kill_tx: watch::Sender<bool>,
            spawned: bool,
            temp_dir: Option<std::path::PathBuf>,
        }
        impl Drop for ReadyGuard<'_> {
            fn drop(&mut self) {
                if !self.spawned {
                    if let Ok(mut map) = self.runtime.sessions.lock() {
                        if let Some(s) = map.get_mut(&self.id) {
                            if s.generation == self.generation {
                                s.active = false;
                                if s.cancel {
                                    s.metrics.status = if s.failed_stop {
                                        "error".to_string()
                                    } else {
                                        "disconnected".to_string()
                                    };
                                }
                                s.kill_tx = None;
                                s.temp_dir = None;
                            }
                        }
                    }
                    let _ = self.kill_tx.send(true);
                    if let Some(dir) = self.temp_dir.take() {
                        let _ = std::fs::remove_dir_all(dir);
                    }
                    if let Some(tx) = self.done_tx.take() {
                        let _ = tx.send(true);
                    }
                }
                self.runtime.emit_state(self.app, self.db, false);
                let _ = self.ready_tx.send(true);
            }
        }

        let mut guard = ReadyGuard {
            runtime: self,
            app,
            db,
            id: id.to_string(),
            generation: session_gen,
            ready_tx,
            done_tx: Some(done_tx),
            kill_tx: kill_tx.clone(),
            spawned: false,
            temp_dir: None,
        };

        let setup_res: Result<(), String> = async {
            let db_for_prep = Arc::clone(db);
            let id_for_prep = id.to_string();
            let (bundle, prepared, helper_st) = tokio::task::spawn_blocking(move || {
                let bundle = load_decrypted_bundle(&db_for_prep, &id_for_prep)?;
                let prepared = prepare_profile(&bundle)?;
                let helper_st = helper::helper_status();
                Ok::<_, String>((bundle, prepared, helper_st))
            })
            .await
            .map_err(|e| format!("准备 VPN 配置任务异常: {e}"))??;
            let candidates: &[&str] = if helper_st.installed {
                &[helper::HELPER_OPENVPN]
            } else {
                SOURCE_BINARIES
            };
            let bin_info = binary_info(candidates).await?;
            let route_table = run_cmd_stdout("/usr/sbin/netstat", &["-rn", "-f", "inet"]).await?;
            self.assert_routes_against(db, id, &prepared.routes, true, &route_table)?;

            {
                let mut map = self.sessions.lock().map_err(|e| e.to_string())?;
                if let Some(s) = map.get_mut(id) {
                    if s.generation != session_gen {
                        return Ok(());
                    }
                    s.config_routes = prepared.routes.clone();
                    s.route_table = route_table;
                }
            }

            let default_before = run_cmd_stdout("/sbin/route", &["-n", "get", "default"]).await?;
            let compact_default = default_before
                .split_whitespace()
                .collect::<Vec<_>>()
                .join(" ");
            self.append_log_gen(
                app,
                id,
                session_gen,
                &format!("连接前默认路由：{compact_default}"),
            );
            if self.is_cancelled_gen(id, session_gen) {
                return Ok(());
            }
            self.append_log_gen(app, id, session_gen, &bin_info.version);
            for w in &prepared.warnings {
                self.append_log_gen(app, id, session_gen, w);
            }

            let dir = tokio::task::spawn_blocking(move || -> Result<std::path::PathBuf, String> {
                let short_id = uuid::Uuid::new_v4().simple().to_string();
                let dir_name = format!("dvpn-{}", &short_id[..12]);
                let base_tmp = std::fs::canonicalize(std::env::temp_dir())
                    .unwrap_or_else(|_| std::env::temp_dir());
                let candidate_dir = base_tmp.join(&dir_name);
                let dir = if candidate_dir.join("m").to_string_lossy().len() < 104 {
                    candidate_dir
                } else {
                    std::path::PathBuf::from("/private/tmp").join(&dir_name)
                };
                std::fs::DirBuilder::new()
                    .mode(0o700)
                    .create(&dir)
                    .map_err(|e| format!("创建临时目录失败: {e}"))?;
                Ok(dir)
            })
            .await
            .map_err(|e| format!("创建临时目录任务异常: {e}"))??;
            guard.temp_dir = Some(dir.clone());

            let socket_path = dir.join("m");
            let socket_str = socket_path.to_string_lossy().into_owned();
            if socket_str.len() >= 104 {
                return Err("临时目录路径过长".to_string());
            }

            let listener = UnixListener::bind(&socket_path)
                .map_err(|e| format!("监听管理套接字失败: {e}"))?;
            std::fs::set_permissions(&socket_path, std::fs::Permissions::from_mode(0o600))
                .map_err(|e| format!("设置管理套接字权限失败: {e}"))?;
            if self.is_cancelled_gen(id, session_gen) {
                return Ok(());
            }

            {
                let mut map = self.sessions.lock().map_err(|e| e.to_string())?;
                if let Some(s) = map.get_mut(id) {
                    if s.generation != session_gen {
                        return Ok(());
                    }
                    s.temp_dir = Some(dir.clone());
                }
            }

            // Credentials only flow over the root-authenticated management Unix socket.
            let config = format!(
                "{}management {} unix\nmanagement-client\nmanagement-hold\nmanagement-query-passwords\n",
                prepared.config,
                management_quote(&socket_str)
            );

            // Spawn management interface listener task (only root peer UID 0 is accepted).
            let mgmt_rt = self.clone();
            let mgmt_app = app.clone();
            let mgmt_db = db.clone();
            let mgmt_id = id.to_string();
            let mgmt_user = bundle.username.clone();
            let mgmt_pass = bundle.password.clone();
            let mgmt_auto_reconnect = profile_rec.auto_reconnect;
            let mgmt_push_filter = prepared.push_filter.clone();
            let mut mgmt_kill_rx = kill_rx.clone();

            tauri::async_runtime::spawn(async move {
                let stream = loop {
                    let accepted = tokio::select! {
                        res = listener.accept() => match res {
                            Ok((s, _)) => Some(s),
                            Err(_) => None,
                        },
                        _ = wait_watch_true(&mut mgmt_kill_rx) => None,
                    };
                    let Some(candidate) = accepted else {
                        drop(listener);
                        return;
                    };
                    if mgmt_rt.is_cancelled_gen(&mgmt_id, session_gen) {
                        drop(candidate);
                        drop(listener);
                        return;
                    }
                    #[cfg(unix)]
                    match candidate.peer_cred() {
                        Ok(cred) if is_trusted_mgmt_peer_uid(cred.uid()) => break candidate,
                        Ok(cred) => {
                            mgmt_rt.append_log_gen(
                                &mgmt_app,
                                &mgmt_id,
                                session_gen,
                                &format!("安全告警：已拒绝非 root 进程连接管理套接字 (uid={})", cred.uid()),
                            );
                            drop(candidate);
                            continue;
                        }
                        Err(e) => {
                            mgmt_rt.append_log_gen(
                                &mgmt_app,
                                &mgmt_id,
                                session_gen,
                                &format!("安全告警：无法校验管理套接字对端身份，已拒绝连接: {e}"),
                            );
                            drop(candidate);
                            continue;
                        }
                    }
                    #[cfg(not(unix))]
                    break candidate;
                };
                drop(listener);
                let (read_half, mut write_half) = stream.into_split();
                let (tx, mut rx) = mpsc::unbounded_channel::<String>();
                if let Ok(mut map) = mgmt_rt.sessions.lock() {
                    if let Some(s) = map.get_mut(&mgmt_id) {
                        if s.generation != session_gen || s.cancel || s.mgmt_tx.is_some() {
                            return;
                        }
                        s.mgmt_tx = Some(tx.clone());
                    } else {
                        return;
                    }
                }
                let _ = tx.send("state on\nlog on all\nbytecount 1\nhold release\n".to_string());

                let mut writer_task = tokio::spawn(async move {
                    while let Some(msg) = rx.recv().await {
                        if write_half.write_all(msg.as_bytes()).await.is_err() {
                            break;
                        }
                    }
                    let _ = write_half.shutdown().await;
                });

                let mut reader = BufReader::new(read_half);
                let mut buf = Vec::new();
                loop {
                    buf.clear();
                    let read_res = read_line_capped(&mut reader, &mut buf, MAX_IPC_LINE_BYTES).await;
                    match read_res {
                        Ok(0) => break,
                        Ok(_) => {
                            if buf.len() > MAX_IPC_LINE_BYTES {
                                break;
                            }
                            let line_cow = String::from_utf8_lossy(&buf);
                            let line = line_cow.trim_end_matches(['\r', '\n']);

                            let mut should_emit = false;
                            let mut conflict_msg: Option<String> = None;
                            let mut log_this = false;
                            let mut stop_now = false;

                            let now_ms = chrono::Utc::now().timestamp_millis();
                            let push_err = profile::validate_push_reply(line).err();
                            let received_routes = if push_err.is_none() {
                                profile::pushed_routes_filtered(line, &mgmt_push_filter)
                            } else {
                                Vec::new()
                            };

                            let route_table_snapshot = {
                                let Ok(mut map) = mgmt_rt.sessions.lock() else {
                                    break;
                                };
                                let Some(s) = map.get_mut(&mgmt_id) else {
                                    break;
                                };
                                if s.generation != session_gen || s.route_conflict {
                                    break;
                                }
                                let prev_status = s.metrics.status.clone();
                                let prev_phase = s.metrics.phase.clone();
                                let prev_detail = s.metrics.detail.clone();
                                let prev_error = s.error.clone();

                                profile::consume_line(&mut s.metrics, line, now_ms);

                                if !received_routes.is_empty() {
                                    s.discovered_routes = received_routes.clone();
                                    should_emit = true;
                                }
                                if line.starts_with(">HOLD:") {
                                    let _ = tx.send("hold release\n".to_string());
                                }
                                if line.starts_with(">PASSWORD:") {
                                    if line.contains("Need 'Auth' username/password") {
                                        let cmd = format!(
                                            "username \"Auth\" {}\npassword \"Auth\" {}\n",
                                            management_quote(&mgmt_user),
                                            management_quote(&mgmt_pass)
                                        );
                                        let _ = tx.send(cmd);
                                    } else {
                                        s.error = if line.contains("Verification Failed") {
                                            "VPN 用户名或密码认证失败".to_string()
                                        } else {
                                            "暂不支持此认证挑战（私钥口令/MFA），请使用兼容配置"
                                                .to_string()
                                        };
                                        let _ = tx.send("signal SIGTERM\n".to_string());
                                    }
                                }
                                if line.starts_with(">LOG:")
                                    || line.starts_with(">FATAL:")
                                    || line.starts_with(">STATE:")
                                {
                                    log_this = true;
                                }
                                if let Some(fatal) = line.strip_prefix(">FATAL:") {
                                    s.error = sanitize_error_text(fatal);
                                    should_emit = true;
                                }
                                if !mgmt_auto_reconnect && s.metrics.phase == "RECONNECTING" {
                                    let _ = tx.send("signal SIGTERM\n".to_string());
                                }
                                if s.metrics.status != prev_status
                                    || s.metrics.phase != prev_phase
                                    || s.metrics.detail != prev_detail
                                    || s.error != prev_error
                                {
                                    should_emit = true;
                                }
                                if !received_routes.is_empty() {
                                    Some(s.route_table.clone())
                                } else {
                                    None
                                }
                            };

                            if let Some(err) = push_err {
                                conflict_msg = Some(err);
                                stop_now = true;
                            } else if let Some(table) = route_table_snapshot {
                                if let Err(err) = mgmt_rt.assert_routes_against(
                                    &mgmt_db,
                                    &mgmt_id,
                                    &received_routes,
                                    false,
                                    &table,
                                ) {
                                    conflict_msg = Some(err);
                                    stop_now = true;
                                }
                            }

                            if let Some(msg) = conflict_msg {
                                let safe_msg = sanitize_error_text(&msg);
                                if let Ok(mut map) = mgmt_rt.sessions.lock() {
                                    if let Some(s) = map.get_mut(&mgmt_id) {
                                        if s.generation == session_gen {
                                            s.error = safe_msg.clone();
                                            s.route_conflict = true;
                                        }
                                    }
                                }
                                mgmt_rt.append_log_gen(
                                    &mgmt_app,
                                    &mgmt_id,
                                    session_gen,
                                    &format!("路由策略校验失败，断开 VPN：{safe_msg}"),
                                );
                                let _ = tx.send("signal SIGTERM\n".to_string());
                                mgmt_rt.emit_state(&mgmt_app, &mgmt_db, false);
                                break;
                            }

                            if log_this {
                                mgmt_rt.append_log_gen(&mgmt_app, &mgmt_id, session_gen, line);
                            }
                            if should_emit {
                                mgmt_rt.emit_state(&mgmt_app, &mgmt_db, false);
                            }
                            if stop_now {
                                break;
                            }
                        }
                        Err(e) => {
                            if !mgmt_rt.is_cancelled_gen(&mgmt_id, session_gen) {
                                if let Ok(mut map) = mgmt_rt.sessions.lock() {
                                    if let Some(s) = map.get_mut(&mgmt_id) {
                                        if s.generation == session_gen && s.error.is_empty() {
                                            s.error = sanitize_error_text(&e.to_string());
                                        }
                                    }
                                }
                                mgmt_rt.emit_state(&mgmt_app, &mgmt_db, false);
                            }
                            break;
                        }
                    }
                }

                drop(tx);
                // Allow any pending `signal SIGTERM` to flush before force-aborting the writer.
                let _ = tokio::time::timeout(
                    std::time::Duration::from_millis(300),
                    &mut writer_task,
                )
                .await;
                writer_task.abort();
                if let Ok(mut map) = mgmt_rt.sessions.lock() {
                    if let Some(s) = map.get_mut(&mgmt_id) {
                        if s.generation == session_gen {
                            s.mgmt_tx = None;
                            s.metrics.download = 0.0;
                            s.metrics.upload = 0.0;
                        }
                    }
                }
                mgmt_rt.emit_state(&mgmt_app, &mgmt_db, false);
            });

            // Prepare validated fallback config file (0600 inside 0700 dir) before spawning so private keys never appear on argv.
            let use_helper = helper_st.installed;
            let privileged_fallback_cmd = if use_helper {
                None
            } else {
                let bin_str = bin_info.binary.clone();
                let dir_clone = dir.clone();
                let cfg_clone = config.clone();
                let cmd = tokio::task::spawn_blocking(move || -> Result<String, String> {
                    let resolved_bin = helper::resolve_allowed_source_binary(&bin_str)?;
                    let bin_sha = helper::sha256_file(&resolved_bin)?;
                    let cfg_path = dir_clone.join("c.ovpn");
                    let mut f = std::fs::OpenOptions::new()
                        .write(true)
                        .create_new(true)
                        .mode(0o600)
                        .open(&cfg_path)
                        .map_err(|e| format!("创建临时配置文件失败: {e}"))?;
                    f.write_all(cfg_clone.as_bytes())
                        .map_err(|e| format!("写入临时配置文件失败: {e}"))?;
                    f.sync_all()
                        .map_err(|e| format!("刷新临时配置文件失败: {e}"))?;
                    drop(f);
                    let cfg_sha = helper::sha256_bytes(cfg_clone.as_bytes());
                    let uid = unsafe { getuid() };
                    Ok(build_privileged_openvpn_command(
                        &cfg_path,
                        &cfg_sha,
                        uid,
                        &resolved_bin,
                        &bin_sha,
                    ))
                })
                .await
                .map_err(|e| format!("准备临时配置任务异常: {e}"))??;
                Some(cmd)
            };

            // Spawn privileged OpenVPN runner (installed helper daemon or macOS osascript prompt).
            let run_rt = self.clone();
            let run_app = app.clone();
            let run_db = db.clone();
            let run_id = id.to_string();
            let run_dir = dir.clone();
            let run_done_tx = guard
                .done_tx
                .take()
                .ok_or_else(|| "内部会话状态异常".to_string())?;
            let run_kill_tx = kill_tx.clone();
            let mut run_kill_rx = kill_rx.clone();
            let mut run_force_kill_rx = force_kill_rx.clone();

            tauri::async_runtime::spawn(async move {
                let (exit_code, run_err, output) = if use_helper {
                    run_via_helper(&config, run_kill_rx, run_force_kill_rx).await
                } else {
                    let shell_cmd = privileged_fallback_cmd.unwrap_or_default();
                    let escaped = serde_json::to_string(&shell_cmd).unwrap_or_default();
                    let apple_script =
                        format!("do shell script {escaped} with administrator privileges\n");
                    match tokio::process::Command::new("/usr/bin/osascript")
                        .arg("-")
                        .stdin(Stdio::piped())
                        .stdout(Stdio::piped())
                        .stderr(Stdio::piped())
                        .kill_on_drop(true)
                        .spawn()
                    {
                        Ok(mut child) => {
                            let child_pid_opt = child.id();
                            if let Some(pid) = child_pid_opt {
                                if let Ok(mut map) = run_rt.sessions.lock() {
                                    if let Some(s) = map.get_mut(&run_id) {
                                        if s.generation == session_gen {
                                            s.child_pid = Some(pid);
                                        }
                                    }
                                }
                            }
                            if let Some(mut stdin) = child.stdin.take() {
                                let _ = stdin.write_all(apple_script.as_bytes()).await;
                                let _ = stdin.shutdown().await;
                            }
                            let out_buf = Arc::new(Mutex::new(String::new()));
                            let t_out = child.stdout.take().map(|mut r| {
                                let b = out_buf.clone();
                                tauri::async_runtime::spawn(async move {
                                    let mut tmp = [0u8; 4096];
                                    while let Ok(n) = r.read(&mut tmp).await {
                                        if n == 0 {
                                            break;
                                        }
                                        if let Ok(mut g) = b.lock() {
                                            g.push_str(&String::from_utf8_lossy(&tmp[..n]));
                                            trim_tail_in_place(&mut g, 12_000);
                                        }
                                    }
                                })
                            });
                            let t_err = child.stderr.take().map(|mut r| {
                                let b = out_buf.clone();
                                tauri::async_runtime::spawn(async move {
                                    let mut tmp = [0u8; 4096];
                                    while let Ok(n) = r.read(&mut tmp).await {
                                        if n == 0 {
                                            break;
                                        }
                                        if let Ok(mut g) = b.lock() {
                                            g.push_str(&String::from_utf8_lossy(&tmp[..n]));
                                            trim_tail_in_place(&mut g, 12_000);
                                        }
                                    }
                                })
                            });

                            // Send graceful SIGTERM on `run_kill_rx` (after management-socket
                            // `signal SIGTERM` grace period) instead of immediate SIGKILL, so the
                            // privileged shell trap can cleanly terminate root `openvpn` without
                            // leaving orphan processes. Escalate to SIGKILL only on force_kill.
                            let mut run_force_kill_inner = run_force_kill_rx.clone();
                            let status = tokio::select! {
                                res = child.wait() => res,
                                _ = wait_watch_true(&mut run_kill_rx) => {
                                    if let Some(pid) = child_pid_opt {
                                        unsafe {
                                            let _ = kill(pid as i32, SIGTERM_NUM);
                                        }
                                    }
                                    tokio::select! {
                                        res = child.wait() => res,
                                        _ = wait_watch_true(&mut run_force_kill_inner) => {
                                            let _ = child.kill().await;
                                            child.wait().await
                                        }
                                    }
                                }
                                _ = wait_watch_true(&mut run_force_kill_rx) => {
                                    let _ = child.kill().await;
                                    child.wait().await
                                }
                            };
                            if let Some(t) = t_out {
                                let _ = t.await;
                            }
                            if let Some(t) = t_err {
                                let _ = t.await;
                            }
                            let collected = out_buf
                                .lock()
                                .map(|g| g.clone())
                                .unwrap_or_default();
                            match status {
                                Ok(st) => (st.code().unwrap_or(1), None, collected),
                                Err(e) => (1, Some(e.to_string()), collected),
                            }
                        }
                        Err(e) => (1, Some(format!("无法启动管理员授权提示: {e}")), String::new()),
                    }
                };

                if !output.trim().is_empty() {
                    run_rt.append_log_gen(&run_app, &run_id, session_gen, output.trim());
                }

                let now_ms = chrono::Utc::now().timestamp_millis();
                if let Ok(mut map) = run_rt.sessions.lock() {
                    if let Some(s) = map.get_mut(&run_id) {
                        if s.generation == session_gen {
                            if (!s.cancel || s.failed_stop) && exit_code != 0 && s.error.is_empty()
                            {
                                let trimmed = output.trim();
                                s.error = if let Some(err) = run_err {
                                    sanitize_error_text(&err)
                                } else if !trimmed.is_empty() {
                                    if trimmed.contains("-128")
                                        || trimmed.contains("User canceled")
                                        || trimmed.contains("用户已取消")
                                    {
                                        "已取消管理员授权".to_string()
                                    } else {
                                        sanitize_error_text(trimmed)
                                    }
                                } else {
                                    "OpenVPN 意外退出".to_string()
                                };
                            }
                            s.disconnected_at = Some(now_ms);
                            s.active = false;
                            s.metrics.status = if !s.error.is_empty() && (!s.cancel || s.failed_stop)
                            {
                                "error".to_string()
                            } else {
                                "disconnected".to_string()
                            };
                            s.metrics.upload = 0.0;
                            s.metrics.download = 0.0;
                            s.mgmt_tx = None;
                            s.child_pid = None;
                            s.temp_dir = None;
                        }
                    }
                }
                let _ = run_kill_tx.send(true);
                let _ = tokio::fs::remove_dir_all(&run_dir).await;
                run_rt.emit_state(&run_app, &run_db, false);
                let _ = run_done_tx.send(true);
            });

            // 120s connection timeout (including waiting for macOS admin password prompt).
            let to_rt = self.clone();
            let to_app = app.clone();
            let to_db = db.clone();
            let to_id = id.to_string();
            let mut to_done_rx = done_rx;
            tauri::async_runtime::spawn(async move {
                tokio::select! {
                    _ = tokio::time::sleep(std::time::Duration::from_secs(120)) => {
                        let timed_out = to_rt.sessions.lock().map(|mut map| {
                            if let Some(s) = map.get_mut(&to_id) {
                                if s.generation == session_gen && s.active && s.metrics.status != "connected" {
                                    s.error = "连接超时（含管理员授权等待），请检查日志".to_string();
                                    return true;
                                }
                            }
                            false
                        }).unwrap_or(false);
                        if timed_out {
                            to_rt.emit_state(&to_app, &to_db, false);
                            to_rt.stop_vpn_gen(&to_app, &to_db, &to_id, true, Some(session_gen)).await;
                        }
                    }
                    _ = wait_watch_true(&mut to_done_rx) => {}
                }
            });

            guard.spawned = true;
            guard.temp_dir = None;
            Ok(())
        }
        .await;

        if let Err(ref e) = setup_res {
            if let Ok(mut map) = self.sessions.lock() {
                if let Some(s) = map.get_mut(id) {
                    if s.generation == session_gen {
                        s.error = sanitize_error_text(e);
                        s.metrics.status = "error".to_string();
                    }
                }
            }
        }
        drop(guard);
        setup_res
    }

    pub async fn stop_vpn(
        self: &Arc<Self>,
        app: &AppHandle,
        db: &Database,
        id: &str,
        failed: bool,
    ) {
        self.stop_vpn_gen(app, db, id, failed, None).await;
    }

    async fn stop_vpn_gen(
        self: &Arc<Self>,
        app: &AppHandle,
        db: &Database,
        id: &str,
        failed: bool,
        expected_gen: Option<u64>,
    ) {
        let (target_gen, mut ready_rx, mut done_rx) = {
            let Ok(mut map) = self.sessions.lock() else {
                return;
            };
            let Some(s) = map.get_mut(id) else {
                return;
            };
            if !s.active {
                return;
            }
            if let Some(exp) = expected_gen {
                if s.generation != exp {
                    return;
                }
            }
            s.cancel = true;
            s.failed_stop = failed;
            s.metrics.status = "stopping".to_string();
            (s.generation, s.ready_rx.clone(), s.done_rx.clone())
        };
        self.emit_state(app, db, false);

        if let Some(ref mut rx) = ready_rx {
            let _ = tokio::time::timeout(
                std::time::Duration::from_secs(10),
                wait_watch_true(rx),
            )
            .await;
        }

        let (kill_tx, force_kill_tx, already_done) = {
            let Ok(mut map) = self.sessions.lock() else {
                return;
            };
            let Some(s) = map.get_mut(id) else {
                return;
            };
            if s.generation != target_gen {
                return;
            }
            // Closing management-client causes OpenVPN to SIGTERM, including if the app crashes.
            if let Some(tx) = s.mgmt_tx.take() {
                let _ = tx.send("signal SIGTERM\n".to_string());
            }
            let done_now = s
                .done_rx
                .as_ref()
                .map(|rx| *rx.borrow())
                .unwrap_or(!s.active);
            (s.kill_tx.clone(), s.force_kill_tx.clone(), done_now)
        };

        if already_done {
            return;
        }

        if let Some(ref mut rx) = done_rx {
            let _ = tokio::time::timeout(
                std::time::Duration::from_secs(4),
                wait_watch_true(rx),
            )
            .await;
        }
        if self.is_active_gen(id, target_gen) {
            if let Some(kill) = kill_tx {
                let _ = kill.send(true);
            }
            if let Some(ref mut rx) = done_rx {
                if tokio::time::timeout(
                    std::time::Duration::from_secs(3),
                    wait_watch_true(rx),
                )
                .await
                .is_err()
                    && self.is_active_gen(id, target_gen)
                {
                    if let Some(force) = force_kill_tx {
                        let _ = force.send(true);
                    }
                }
            }
        }
    }

    pub async fn stop_all_vpns(self: &Arc<Self>, app: &AppHandle, db: &Arc<Database>) {
        let ids: Vec<String> = self
            .sessions
            .lock()
            .map(|m| {
                m.iter()
                    .filter(|(_, s)| s.active)
                    .map(|(k, _)| k.clone())
                    .collect()
            })
            .unwrap_or_default();
        let mut join_set = tokio::task::JoinSet::new();
        for id in ids {
            let rt = Arc::clone(self);
            let app_c = app.clone();
            let db_c = Arc::clone(db);
            join_set.spawn(async move {
                rt.stop_vpn(&app_c, &db_c, &id, false).await;
            });
        }
        while join_set.join_next().await.is_some() {}
    }

    pub async fn start_all_vpns(
        self: &Arc<Self>,
        app: &AppHandle,
        db: &Arc<Database>,
        silent: bool,
        auto_connect_only: bool,
    ) -> Vec<String> {
        let db_c = Arc::clone(db);
        let (installed, records) = tokio::task::spawn_blocking(move || {
            let installed = if silent {
                helper::helper_status().installed
            } else {
                true
            };
            let records = if installed {
                load_profiles(&db_c).unwrap_or_default()
            } else {
                Vec::new()
            };
            (installed, records)
        })
        .await
        .unwrap_or((false, Vec::new()));
        if silent && !installed {
            return Vec::new();
        }
        let targets: Vec<VpnProfileRecord> = if auto_connect_only {
            records.into_iter().filter(|p| p.auto_connect).collect()
        } else {
            records
        };
        let mut errors = Vec::new();
        for p in targets {
            if let Err(e) = self.start_vpn(app, db, &p.id).await {
                errors.push(format!("{}: {e}", p.name));
            }
        }
        errors
    }

    pub async fn handle_helper(
        self: &Arc<Self>,
        app: &AppHandle,
        db: &Arc<Database>,
        action: &str,
    ) -> Result<VpnHelperStatus, String> {
        if action == "status" {
            return tokio::task::spawn_blocking(helper::helper_status)
                .await
                .map_err(|e| format!("读取 VPN 服务状态异常: {e}"));
        }
        #[cfg(not(target_os = "macos"))]
        {
            let _ = (app, db);
            return Err("VPN 服务仅支持 macOS".to_string());
        }
        #[cfg(target_os = "macos")]
        {
            if action != "install" && action != "uninstall" {
                return Err("未知 VPN 服务操作".to_string());
            }
            // Reinstalling restarts the launchd job, which terminates helper-run tunnels.
            self.stop_all_vpns(app, db).await;
            if action == "uninstall" {
                return helper::uninstall_helper().await;
            }
            let info = binary_info(SOURCE_BINARIES).await?;
            helper::install_helper(&info.binary).await
        }
    }

    pub async fn diagnostics(&self) -> VpnDiagnostics {
        let helper_st = tokio::task::spawn_blocking(helper::helper_status)
            .await
            .unwrap_or(VpnHelperStatus {
                installed: false,
                version: None,
                outdated: false,
            });
        #[cfg(target_os = "macos")]
        {
            let (bin_res, def_res, tbl_res) = tokio::join!(
                binary_info(SOURCE_BINARIES),
                run_cmd_stdout("/sbin/route", &["-n", "get", "default"]),
                run_cmd_stdout("/usr/sbin/netstat", &["-rn", "-f", "inet"]),
            );
            VpnDiagnostics {
                binary: match bin_res {
                    Ok(info) => VpnBinaryInfo {
                        binary: Some(info.binary),
                        version: Some(info.version),
                        error: None,
                    },
                    Err(e) => VpnBinaryInfo {
                        binary: None,
                        version: None,
                        error: Some(e),
                    },
                },
                default_route: def_res.unwrap_or_else(|e| e),
                route_table: tbl_res.unwrap_or_else(|e| e),
                helper: helper_st,
            }
        }
        #[cfg(not(target_os = "macos"))]
        {
            VpnDiagnostics {
                binary: VpnBinaryInfo {
                    binary: None,
                    version: None,
                    error: Some("本机 VPN 仅支持 macOS".to_string()),
                },
                default_route: String::new(),
                route_table: String::new(),
                helper: helper_st,
            }
        }
    }

    #[cfg_attr(not(target_os = "macos"), allow(dead_code))]
    fn is_cancelled_gen(&self, id: &str, generation: u64) -> bool {
        self.sessions
            .lock()
            .map(|m| {
                m.get(id)
                    .map(|s| s.generation != generation || s.cancel)
                    .unwrap_or(true)
            })
            .unwrap_or(true)
    }

    #[cfg_attr(not(target_os = "macos"), allow(dead_code))]
    fn assert_routes_against(
        &self,
        db: &Database,
        id: &str,
        selected: &[String],
        selected_is_static: bool,
        table: &str,
    ) -> Result<(), String> {
        let records = load_profiles(db).unwrap_or_default();
        let active_peers: Vec<(String, Vec<String>, Vec<String>)> = self
            .sessions
            .lock()
            .map(|map| {
                records
                    .iter()
                    .filter(|p| p.id != id)
                    .filter_map(|p| {
                        let s = map.get(&p.id)?;
                        if !s.active {
                            return None;
                        }
                        Some((
                            p.name.clone(),
                            s.config_routes.clone(),
                            s.discovered_routes.clone(),
                        ))
                    })
                    .collect()
            })
            .unwrap_or_default();
        assert_routes_with_policy(selected, selected_is_static, &active_peers, table)
    }
}

#[cfg(target_os = "macos")]
async fn run_via_helper(
    config: &str,
    mut kill_rx: watch::Receiver<bool>,
    mut force_kill_rx: watch::Receiver<bool>,
) -> (i32, Option<String>, String) {
    use base64::engine::general_purpose::STANDARD as B64;
    use base64::Engine;
    use tokio::io::{AsyncWriteExt, BufReader};
    use tokio::net::UnixStream;

    if *kill_rx.borrow() || *force_kill_rx.borrow() {
        return (0, None, String::new());
    }
    let connect_res = tokio::select! {
        res = UnixStream::connect(helper::HELPER_SOCKET) => Some(res),
        _ = wait_watch_true(&mut kill_rx) => None,
        _ = wait_watch_true(&mut force_kill_rx) => None,
    };
    let Some(connect_res) = connect_res else {
        return (0, None, String::new());
    };
    let stream = match connect_res {
        Ok(s) => s,
        Err(e) => return (1, Some(format!("无法连接 VPN 服务：{e}")), String::new()),
    };
    let (read_half, mut write_half) = stream.into_split();
    let payload = format!("CONNECT {}\n", B64.encode(config.as_bytes()));
    let write_res = tokio::select! {
        res = write_half.write_all(payload.as_bytes()) => Some(res),
        _ = wait_watch_true(&mut kill_rx) => None,
        _ = wait_watch_true(&mut force_kill_rx) => None,
    };
    match write_res {
        None => {
            let _ = write_half.shutdown().await;
            return (0, None, String::new());
        }
        Some(Err(e)) => return (1, Some(format!("无法连接 VPN 服务：{e}")), String::new()),
        Some(Ok(())) => {}
    }

    let mut reader = BufReader::new(read_half);
    let mut line_buf = Vec::new();
    let mut output = String::new();
    let mut code: Option<i32> = None;
    let mut graceful_sent = false;

    loop {
        line_buf.clear();
        let read_res = tokio::select! {
            res = read_line_capped(&mut reader, &mut line_buf, MAX_IPC_LINE_BYTES) => res,
            _ = wait_watch_true(&mut kill_rx), if !graceful_sent => {
                graceful_sent = true;
                let _ = write_half.shutdown().await;
                continue;
            }
            _ = wait_watch_true(&mut force_kill_rx) => {
                let _ = write_half.shutdown().await;
                break;
            }
        };
        match read_res {
            Ok(0) => break,
            Ok(_) => {
                if line_buf.len() > MAX_IPC_LINE_BYTES {
                    break;
                }
                let raw = String::from_utf8_lossy(&line_buf);
                let line = raw.trim_end_matches(['\r', '\n']);
                if let Some(rest) = line.strip_prefix("@@DORAEMON ") {
                    if rest == "OK" {
                        continue;
                    }
                    if let Some(err_msg) = rest.strip_prefix("ERR ") {
                        code = Some(1);
                        output.push_str(&format!("VPN 服务拒绝连接：{err_msg}\n"));
                    } else if rest == "ERR" {
                        code = Some(1);
                        output.push_str("VPN 服务拒绝连接\n");
                    } else if let Some(exit_s) = rest.strip_prefix("EXIT ") {
                        code = exit_s.trim().parse::<i32>().ok();
                    }
                } else {
                    output.push_str(line);
                    output.push('\n');
                }
                trim_tail_in_place(&mut output, 12_000);
            }
            Err(e) => {
                return (1, Some(format!("无法连接 VPN 服务：{e}")), output);
            }
        }
    }
    (code.unwrap_or(1), None, output)
}

#[cfg(target_os = "macos")]
struct FoundBinary {
    binary: String,
    version: String,
}

#[cfg(target_os = "macos")]
async fn binary_info(candidates: &[&str]) -> Result<FoundBinary, String> {
    let re = Regex::new(r"OpenVPN 2\.[567]\.").expect("valid version regex");
    for &binary in candidates {
        if !std::path::Path::new(binary).exists() {
            continue;
        }
        let Ok(stdout) = run_cmd_stdout(binary, &["--version"]).await else {
            continue;
        };
        if !re.is_match(&stdout) {
            return Err("需要 OpenVPN 2.5–2.7".to_string());
        }
        let version = stdout.lines().next().unwrap_or("OpenVPN").to_string();
        return Ok(FoundBinary {
            binary: binary.to_string(),
            version,
        });
    }
    if candidates == SOURCE_BINARIES {
        Err("未找到已安装的 OpenVPN（检查 /opt/homebrew/sbin 或 /usr/local/sbin）".to_string())
    } else {
        Err("VPN 服务中的 OpenVPN 不可用，请重新安装 VPN 服务".to_string())
    }
}

#[cfg(target_os = "macos")]
async fn run_cmd_stdout(program: &str, args: &[&str]) -> Result<String, String> {
    let fut = tokio::process::Command::new(program)
        .args(args)
        .kill_on_drop(true)
        .output();
    let output = tokio::time::timeout(std::time::Duration::from_secs(5), fut)
        .await
        .map_err(|_| format!("执行 {program} 超时"))?
        .map_err(|e| format!("执行 {program} 失败: {e}"))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        return Err(if stderr.is_empty() {
            format!("{program} 退出码 {:?}", output.status.code())
        } else {
            stderr
        });
    }
    Ok(String::from_utf8_lossy(&output.stdout).into_owned())
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn management_quote(s: &str) -> String {
    format!("\"{}\"", s.replace('\\', "\\\\").replace('"', "\\\""))
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn trim_tail_in_place(s: &mut String, max_chars: usize) {
    let count = s.chars().count();
    if count > max_chars {
        let skip = count - max_chars;
        if let Some((byte_idx, _)) = s.char_indices().nth(skip) {
            s.drain(..byte_idx);
        }
    }
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn take_tail_chars(s: &str, max_chars: usize) -> String {
    let count = s.chars().count();
    if count <= max_chars {
        return s.to_string();
    }
    match s.char_indices().nth(count - max_chars) {
        Some((idx, _)) => s[idx..].to_string(),
        None => s.to_string(),
    }
}

fn is_sensitive_vpn_line(raw_line: &str) -> bool {
    static SENSITIVE_RE: OnceLock<Regex> = OnceLock::new();
    let re = SENSITIVE_RE.get_or_init(|| {
        Regex::new(r"(?i)MANAGEMENT: CMD|auth-token|PASSWORD:|username |password ")
            .expect("valid sensitive log regex")
    });
    re.is_match(raw_line)
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn sanitize_error_text(raw: &str) -> String {
    let kept: Vec<&str> = raw
        .lines()
        .filter(|line| !is_sensitive_vpn_line(line))
        .collect();
    let joined = kept.join("\n");
    let trimmed = joined.trim();
    if trimmed.is_empty() {
        "OpenVPN 返回错误（敏感详情已脱敏）".to_string()
    } else {
        take_tail_chars(trimmed, MAX_LOG_LINE_CHARS)
    }
}

pub fn format_sanitized_log_line(raw_line: &str) -> Option<String> {
    if is_sensitive_vpn_line(raw_line) {
        return None;
    }
    let truncated: String = raw_line.chars().take(MAX_LOG_LINE_CHARS).collect();
    let ts = chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
    Some(format!("{ts} {truncated}"))
}

fn is_strict_subset(narrow: &profile::CidrRange, wide: &profile::CidrRange) -> bool {
    narrow.start >= wide.start
        && narrow.end <= wide.end
        && (narrow.start != wide.start || narrow.end != wide.end)
}

// Allow longest-prefix-match coexistence only when the strictly narrower route is explicitly static.
fn is_allowed_lpm_override(
    a: &profile::CidrRange,
    a_static: bool,
    b: &profile::CidrRange,
    b_static: bool,
) -> bool {
    (a_static && is_strict_subset(a, b)) || (b_static && is_strict_subset(b, a))
}

pub fn assert_routes(
    selected: &[String],
    active_peer_routes: &[(String, Vec<String>)],
    netstat_table: &str,
) -> Result<(), String> {
    let peers: Vec<(String, Vec<String>, Vec<String>)> = active_peer_routes
        .iter()
        .map(|(name, routes)| (name.clone(), Vec::new(), routes.clone()))
        .collect();
    assert_routes_with_policy(selected, false, &peers, netstat_table)
}

fn assert_routes_with_policy(
    selected: &[String],
    selected_is_static: bool,
    active_peers: &[(String, Vec<String>, Vec<String>)],
    netstat_table: &str,
) -> Result<(), String> {
    if selected.is_empty() {
        return Ok(());
    }
    let selected_ranges: Vec<(&String, profile::CidrRange)> = selected
        .iter()
        .map(|s| Ok((s, cidr(s)?)))
        .collect::<Result<_, String>>()?;

    let mut peer_static_ranges: Vec<profile::CidrRange> = Vec::new();
    for (peer_name, peer_static, peer_pushed) in active_peers {
        for (b_str, b_is_static) in peer_static
            .iter()
            .map(|r| (r, true))
            .chain(peer_pushed.iter().map(|r| (r, false)))
        {
            if let Ok(b_range) = cidr(b_str) {
                if b_is_static {
                    peer_static_ranges.push(b_range.clone());
                }
                for (a_str, a_range) in &selected_ranges {
                    if overlaps(a_range, &b_range)
                        && !is_allowed_lpm_override(
                            a_range,
                            selected_is_static,
                            &b_range,
                            b_is_static,
                        )
                    {
                        return Err(format!("网段冲突：{a_str} 与 {peer_name} 的 {b_str}"));
                    }
                }
            }
        }
    }

    static DEST_RE: OnceLock<Regex> = OnceLock::new();
    let dest_re = DEST_RE
        .get_or_init(|| Regex::new(r"^\d+(\.\d+){0,3}(/\d+)?$").expect("valid route dest regex"));

    for line in netstat_table.lines() {
        let Some(destination) = line.split_whitespace().next() else {
            continue;
        };
        if !dest_re.is_match(destination) {
            continue;
        }
        let (ip_part, prefix_opt) = match destination.split_once('/') {
            Some((ip, p)) => (ip, Some(p)),
            None => (destination, None),
        };
        let mut parts: Vec<&str> = ip_part.split('.').collect();
        let bits = match prefix_opt {
            Some("0") => continue,
            Some(p) => p.to_string(),
            None => (parts.len() * 8).to_string(),
        };
        while parts.len() < 4 {
            parts.push("0");
        }
        let expanded = format!("{}/{bits}", parts.join("."));
        let Ok(existing) = cidr(&expanded) else {
            continue;
        };
        let existing_is_peer_static = peer_static_ranges
            .iter()
            .any(|p| p.start == existing.start && p.end == existing.end);
        for (_, r_range) in &selected_ranges {
            if overlaps(r_range, &existing)
                && !is_allowed_lpm_override(
                    r_range,
                    selected_is_static,
                    &existing,
                    existing_is_peer_static,
                )
            {
                return Err(format!(
                    "与系统路由 {destination} 冲突，请先检查网络诊断"
                ));
            }
        }
    }
    Ok(())
}

fn is_main_window_visible(app: &AppHandle) -> bool {
    app.try_state::<crate::db::AppState>()
        .map(|s| s.main_window_visible.load(Ordering::Relaxed))
        .unwrap_or(false)
}

fn load_profiles(db: &Database) -> Result<Vec<VpnProfileRecord>, String> {
    let conn = db.read_conn()?;
    let mut stmt = conn
        .prepare(
            "SELECT id, name, routes_json, auto_reconnect, auto_connect, warnings_json, updated_at
             FROM vpn_profiles
             ORDER BY rowid ASC",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], |r| {
            let routes_json: String = r.get(2)?;
            let warnings_json: String = r.get(5)?;
            Ok(VpnProfileRecord {
                id: r.get(0)?,
                name: r.get(1)?,
                routes: serde_json::from_str(&routes_json).unwrap_or_default(),
                auto_reconnect: r.get::<_, i64>(3)? != 0,
                auto_connect: r.get::<_, i64>(4)? != 0,
                warnings: serde_json::from_str(&warnings_json).unwrap_or_default(),
                updated_at: r.get(6)?,
            })
        })
        .map_err(|e| e.to_string())?;
    Ok(rows.filter_map(Result::ok).collect())
}

fn load_profile_by_id(db: &Database, id: &str) -> Result<Option<VpnProfileRecord>, String> {
    let conn = db.read_conn()?;
    let mut stmt = conn
        .prepare(
            "SELECT id, name, routes_json, auto_reconnect, auto_connect, warnings_json, updated_at
             FROM vpn_profiles
             WHERE id = ?1",
        )
        .map_err(|e| e.to_string())?;
    let mut rows = stmt
        .query_map(params![id], |r| {
            let routes_json: String = r.get(2)?;
            let warnings_json: String = r.get(5)?;
            Ok(VpnProfileRecord {
                id: r.get(0)?,
                name: r.get(1)?,
                routes: serde_json::from_str(&routes_json).unwrap_or_default(),
                auto_reconnect: r.get::<_, i64>(3)? != 0,
                auto_connect: r.get::<_, i64>(4)? != 0,
                warnings: serde_json::from_str(&warnings_json).unwrap_or_default(),
                updated_at: r.get(6)?,
            })
        })
        .map_err(|e| e.to_string())?;
    Ok(rows.next().and_then(Result::ok))
}

fn load_decrypted_bundle(db: &Database, id: &str) -> Result<VpnBundle, String> {
    let encrypted: String = {
        let conn = db.read_conn()?;
        conn.query_row(
            "SELECT encrypted_bundle FROM vpn_profiles WHERE id = ?1",
            params![id],
            |r| r.get(0),
        )
        .map_err(|_| "VPN 凭据不存在，请重新导入 VPN 配置".to_string())?
    };
    let plain = secret::decrypt_local(&db.data_dir, &encrypted)?;
    serde_json::from_str(&plain)
        .map_err(|_| "VPN 凭据解密失败，请移除并重新导入 VPN 配置".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::VpnFile;
    use base64::engine::general_purpose::STANDARD as B64;
    use base64::Engine;
    use bundle::normalize_vpn_bundle;
    use profile::{consume_line, pushed_routes, routes};

    fn make_file(name: &str, text: &str) -> VpnFile {
        VpnFile {
            name: name.to_string(),
            content: B64.encode(text.as_bytes()),
        }
    }

    fn make_bundle(extra: &str, extra_files: Vec<VpnFile>) -> VpnBundle {
        let mut files = vec![make_file(
            "client.ovpn",
            &format!(
                "client\ndev tun\nproto tcp\nremote 82.156.108.14 1298\nauth-user-pass credentials.txt\n<ca>\nTEST CERTIFICATE\n</ca>\n{extra}"
            ),
        )];
        files.extend(extra_files);
        VpnBundle {
            files,
            username: "vpn-user".to_string(),
            password: "vpn-secret".to_string(),
        }
    }

    #[test]
    fn bundle_imports_and_resolves_basename_certs_only() {
        let b = VpnBundle {
            files: vec![
                make_file(
                    "client.ovpn",
                    "client\ndev tun\nremote vpn.example.test 1194\nauth-user-pass\nca \"C:\\certs\\company ca.crt\"\n",
                ),
                make_file("company ca.crt", "CA DATA"),
            ],
            username: "vpn-user".to_string(),
            password: "vpn-secret".to_string(),
        };
        let norm = normalize_vpn_bundle(&b, false).unwrap();
        assert!(norm
            .config
            .contains("ca \"/run/doraemon/profile/company ca.crt\""));
        assert!(norm
            .config
            .contains("auth-user-pass /run/doraemon/auth.txt"));
        assert!(norm.config.contains("remote-cert-tls server"));
        assert!(!norm.config.contains("vpn-secret"));
        assert!(!norm.config.contains("vpn-user"));
        assert_eq!(norm.files.len(), 1);
    }

    #[test]
    fn bundle_rejects_dangerous_directives_and_bad_inputs() {
        for directive in [
            "up /tmp/run",
            "plugin /tmp/plugin.so",
            "config other.conf",
            "management 0.0.0.0 4444",
            "log /tmp/log",
            "setenv PATH /bad",
            "setenv opt plugin /tmp/evil.so",
            "script-security 3",
            "http-proxy host 80 secrets.txt",
            "ca /etc/passwd",
            "<connection>\nremote evil\n</connection>",
            "<ca>\nUNCLOSED",
        ] {
            assert!(
                prepare_profile(&make_bundle(directive, vec![])).is_err(),
                "expected rejection for: {directive}"
            );
        }
        assert!(prepare_profile(&make_bundle("setenv opt tun-mtu 1400", vec![])).is_ok());

        let mut dup = make_bundle("", vec![make_file("other.ovpn", "client\nremote x 1194\n")]);
        assert!(prepare_profile(&dup).is_err());
        dup.files[1].name = "../key".to_string();
        assert!(prepare_profile(&dup).is_err());

        let mut missing_pw = make_bundle("", vec![]);
        missing_pw.password.clear();
        assert!(prepare_profile(&missing_pw).is_err());

        let mut bad_user = make_bundle("", vec![]);
        bad_user.username = "user\nother".to_string();
        assert!(prepare_profile(&bad_user).is_err());

        let tap = VpnBundle {
            files: vec![make_file("a.ovpn", "client\ndev tap\nremote x 1194\n")],
            username: String::new(),
            password: String::new(),
        };
        assert!(prepare_profile(&tap).is_err());
    }

    #[test]
    fn prepare_profile_inlines_certs_blocks_default_routes_and_keeps_private_routes() {
        let prepared = prepare_profile(&make_bundle(
            "cipher AES-256-CBC\ncompress lz4\npersist-tun\nsetenv ALLOW_PASSWORD_SAVE 1\ncert client.crt\nroute 192.168.3.0 255.255.255.0\nroute 10.20.0.0 255.255.0.0 vpn_gateway\nroute 172.16.4.0 255.255.252.0 10.8.0.1 100\n",
            vec![make_file("client.crt", "TEST PEM")],
        ))
        .unwrap();
        assert!(prepared.config.contains("<cert>\nTEST PEM\n</cert>"));
        assert!(prepared.config.contains("cipher \"AES-256-CBC\""));
        assert!(prepared.config.contains("pull-filter ignore \"redirect-gateway\""));
        assert!(prepared.config.contains("script-security 1\nauth-nocache\n"));
        assert!(!prepared.config.contains("vpn-secret"));
        assert!(!prepared.config.contains("/run/doraemon"));
        assert!(!prepared.config.contains("route-nopull"));
        assert_eq!(
            prepared.routes,
            vec!["192.168.3.0/24", "10.20.0.0/16", "172.16.4.0/22"]
        );

        for def_opt in [
            "redirect-gateway def1",
            "redirect-private",
            "route default",
            "route 0.0.0.0 0.0.0.0",
            "route 0.0.0.0/0",
            "route 0.0.0.0 128.0.0.0",
            "route 128.0.0.0 128.0.0.0",
            "route 0.0.0.0 192.0.0.0",
            "route-ipv6 ::/0",
            "route-ipv6 0::/0",
            "route-ipv6 ::/1",
            "route-ipv6 8000::/1",
            "route-ipv6 2000::/3",
            "setenv opt redirect-gateway def1",
            "setenv opt route 0.0.0.0 0.0.0.0",
            "setenv opt route 0.0.0.0 192.0.0.0",
            "setenv opt route-ipv6 2000::/3",
        ] {
            let err = prepare_profile(&make_bundle(def_opt, vec![])).unwrap_err();
            assert!(err.contains("默认出口"), "unexpected error for {def_opt}: {err}");
        }

        for bad_opt in [
            "setenv opt dev tap",
            "setenv opt dev-type tap",
            "setenv opt remote-cert-tls client",
            "setenv opt setenv opt tun-mtu 1400",
            "route 8.8.8.0 255.255.255.0",
            "route 10.0.0.0 254.0.0.0",
            "route 172.16.0.0 255.224.0.0",
            "route-ipv6 fd00::/6",
            "route-ipv6 fe80::/10",
            "route-ipv6 2606:4700::/32",
            "ifconfig 1.2.3.4 255.255.255.0",
            "ifconfig 10.8.0.2 8.8.8.8",
            "ifconfig 100.64.0.2 255.255.255.0",
            "ifconfig 10.8.0.2 254.0.0.0",
            "ifconfig 10.8.0.2 255.0.255.0",
            "ifconfig 10.8.0.2",
            "setenv opt ifconfig 1.2.3.4 255.255.255.0",
            "ifconfig-ipv6 2001:db8::1/64 2001:db8::2",
            "ifconfig-ipv6 fd00::1/64 2001:db8::2",
            "ifconfig-ipv6 fd00::1/6 fd00::2",
            "ifconfig-ipv6 fe80::1/9 fe80::2",
            "setenv opt ifconfig-ipv6 2001:db8::1/64 2001:db8::2",
        ] {
            assert!(
                prepare_profile(&make_bundle(bad_opt, vec![])).is_err(),
                "expected rejection for: {bad_opt}"
            );
        }

        let nested_private = prepare_profile(&make_bundle(
            "setenv opt route 10.30.0.0 255.255.0.0\nroute-ipv6 fd12:3456::/48\nifconfig 10.8.0.2 255.255.255.0\nifconfig 10.8.0.2 10.8.0.1\nsetenv opt ifconfig 192.168.10.2 255.255.255.252\nifconfig-ipv6 fd12::1/64 fd12::2\nifconfig-ipv6 fe80::1/64 fe80::2\nsetenv opt ifconfig-ipv6 fd12::1/64 fd12::2\n",
            vec![],
        ))
        .unwrap();
        assert_eq!(nested_private.routes, vec!["10.30.0.0/16"]);
    }

    #[test]
    fn watch_cancel_does_not_lose_early_signal_and_peer_uid_requires_root() {
        assert!(is_trusted_mgmt_peer_uid(0));
        assert!(!is_trusted_mgmt_peer_uid(501));
        assert!(!is_trusted_mgmt_peer_uid(1000));

        let rt = tokio::runtime::Runtime::new().unwrap();
        rt.block_on(async {
            let (tx, mut rx) = watch::channel(false);
            // Send before awaiting; unlike Notify::notify_waiters(), watch retains the signal.
            let _ = tx.send(true);
            tokio::time::timeout(
                std::time::Duration::from_millis(100),
                wait_watch_true(&mut rx),
            )
            .await
            .expect("pre-signaled watch should resolve immediately");
        });
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn fallback_privileged_command_isolates_openssl_and_avoids_argv_secrets() {
        let cfg_sha = "b".repeat(64);
        let bin_sha = "c".repeat(64);
        let cmd = build_privileged_openvpn_command(
            std::path::Path::new("/private/tmp/dvpn-abc/c.ovpn"),
            &cfg_sha,
            501,
            std::path::Path::new("/opt/homebrew/Cellar/openvpn/2.6.12/sbin/openvpn"),
            &bin_sha,
        );
        assert!(cmd.contains("OPENSSL_CONF=/dev/null"));
        assert!(cmd.contains("OPENSSL_MODULES=/nonexistent"));
        assert!(cmd.contains("OPENSSL_ENGINES=/nonexistent"));
        assert!(cmd.contains("[ ! -L \"$src\" ]"));
        assert!(cmd.contains("shasum -a 256"));
        assert!(cmd.contains("stat -f %u"));
        assert!(cmd.contains(&cfg_sha));
        assert!(cmd.contains(&bin_sha));
        assert!(!cmd.contains("base64"));
        assert!(!cmd.contains("/dev/stdin"));

        let st = std::process::Command::new("/bin/sh")
            .args(["-n", "-c", &cmd])
            .status()
            .unwrap();
        assert!(st.success(), "/bin/sh -n failed for fallback privileged cmd");
    }

    #[test]
    fn pushed_routes_and_cidr_overlaps() {
        let log = ">LOG:1,I,PUSH: Received control message: 'PUSH_REPLY,route 10.20.0.0 255.255.0.0 vpn_gateway,route 172.16.4.0 255.255.252.0 10.8.0.1 100,route 192.168.9.0 255.255.255.0 default 50,route 8.8.8.0 255.255.255.0 vpn_gateway,route 10.30.0.0 255.255.0.0.1,route 10.40.0.0 255.0.255.0'";
        assert_eq!(
            pushed_routes(log),
            vec!["10.20.0.0/16", "172.16.4.0/22", "192.168.9.0/24"]
        );
        // Adjacent comma-separated routes without gateway args
        assert_eq!(
            pushed_routes("PUSH_REPLY,route 10.1.0.0 255.255.0.0,route 192.168.1.0 255.255.255.0"),
            vec!["10.1.0.0/16", "192.168.1.0/24"]
        );
        assert!(routes(&["8.8.8.0/24".to_string()]).is_err());
        assert!(overlaps(&cidr("10.0.0.0/8").unwrap(), &cidr("10.10.0.0/24").unwrap()));
        assert!(!overlaps(&cidr("10.0.0.0/24").unwrap(), &cidr("10.10.0.0/24").unwrap()));
    }

    #[test]
    fn validate_push_reply_allows_private_and_rejects_abnormal() {
        let good = ">LOG:1,I,PUSH: Received control message: 'PUSH_REPLY,route 10.20.0.0 255.255.0.0 vpn_gateway,route 172.16.4.0 255.255.252.0,route 192.168.9.0 255.255.255.0,route-ipv6 fd12:3456::/48,ifconfig 10.8.0.2 255.255.255.0,ifconfig 10.8.0.6 10.8.0.5,ifconfig-ipv6 fd12::2/64 fd12::1,ifconfig-ipv6 fe80::2/64 fe80::1,topology subnet,ping 10,dhcp-option DNS 10.0.0.1'";
        assert!(profile::validate_push_reply(good).is_ok());
        assert!(profile::validate_push_reply(">LOG:1,I,Initialization Sequence Completed").is_ok());

        // Literal prefixes guaranteed to be dropped by prepended `pull-filter ignore` remain compatible.
        for filtered in [
            ">LOG:1,I,PUSH: Received control message: 'PUSH_REPLY,redirect-gateway def1,route 10.20.0.0 255.255.0.0'",
            "PUSH_REPLY,redirect-private",
            "PUSH_REPLY,route default",
            "PUSH_REPLY,route 0.0.0.0 0.0.0.0",
            "PUSH_REPLY,route 0.0.0.0 128.0.0.0",
            "PUSH_REPLY,route-ipv6 ::/0",
            "PUSH_REPLY,route-ipv6 2000::/3",
        ] {
            assert!(
                profile::validate_push_reply(filtered).is_ok(),
                "expected safeguard-filtered option to stay compatible: {filtered}"
            );
        }

        // Evasion variants, split /3+ default routes, public/Tailscale routes, and public ifconfig must reject.
        for bad in [
            "PUSH_REPLY, redirect-gateway def1",
            "PUSH_REPLY,--redirect-gateway def1",
            "PUSH_REPLY,redirect-gateway\tdef1",
            "PUSH_REPLY,route  0.0.0.0 0.0.0.0",
            "PUSH_REPLY,route 0.0.0.0/0",
            "PUSH_REPLY,route 0.0.0.0 224.0.0.0",
            "PUSH_REPLY,route 8.8.8.0 255.255.255.0 vpn_gateway",
            "PUSH_REPLY,route 100.64.0.0 255.192.0.0",
            "PUSH_REPLY,route 100.100.100.100",
            "PUSH_REPLY,route-ipv6 2000::/4",
            "PUSH_REPLY,route-ipv6 0000::/0",
            "PUSH_REPLY,route-ipv6 2001:db8::/32",
            "PUSH_REPLY,ifconfig 1.2.3.4 255.255.255.0",
            "PUSH_REPLY,ifconfig 10.8.0.2 100.64.0.1",
            "PUSH_REPLY,ifconfig-ipv6 2001:db8::2/64 2001:db8::1",
            ">LOG:1,I,PUSH: Received control message: 'PUSH_REPLY,setenv opt redirect-gateway def1'",
        ] {
            assert!(
                profile::validate_push_reply(bad).is_err(),
                "expected PUSH_REPLY rejection for: {bad}"
            );
        }
    }

    #[test]
    fn assert_routes_detects_peer_and_system_conflicts() {
        let peers = vec![("Corp".to_string(), vec!["10.10.0.0/16".to_string()])];
        assert!(assert_routes(&["10.10.5.0/24".to_string()], &peers, "").is_err());
        assert!(assert_routes(&["10.20.0.0/24".to_string()], &peers, "").is_ok());

        let netstat = "Routing tables\ndefault 192.168.0.1 UGScg en0\n192.168.0/24 link#6 UCS en0\n127.0.0.1 127.0.0.1 UH lo0\n";
        assert!(assert_routes(&["192.168.0.0/24".to_string()], &[], netstat).is_err());
        assert!(assert_routes(&["192.168.3.0/24".to_string()], &[], netstat).is_ok());
    }

    #[test]
    fn pushed_routes_respects_route_nopull_and_pull_filter_order() {
        let push_log = ">LOG:1,I,PUSH: Received control message: 'PUSH_REPLY,route 10.20.0.0 255.255.0.0,route 192.168.3.0 255.255.255.0'";

        let nopull = prepare_profile(&make_bundle(
            "route-nopull\nroute 192.168.3.6 255.255.255.255",
            vec![],
        ))
        .unwrap();
        assert_eq!(nopull.routes, vec!["192.168.3.6/32"]);
        assert!(profile::pushed_routes_filtered(push_log, &nopull.push_filter).is_empty());

        // Exact full-segment match at end of single-quoted PUSH_REPLY keeps other pushed routes.
        let ignore_subnet = prepare_profile(&make_bundle(
            "pull-filter ignore \"route 192.168.3.0 255.255.255.0\"\nroute 192.168.3.6 255.255.255.255",
            vec![],
        ))
        .unwrap();
        assert_eq!(
            profile::pushed_routes_filtered(push_log, &ignore_subnet.push_filter),
            vec!["10.20.0.0/16"]
        );

        // First matching pull-filter wins: accept before broader ignore preserves the route.
        let accept_then_ignore = prepare_profile(&make_bundle(
            "pull-filter accept \"route 10.20.0.0\"\npull-filter ignore \"route \"",
            vec![],
        ))
        .unwrap();
        assert_eq!(
            profile::pushed_routes_filtered(push_log, &accept_then_ignore.push_filter),
            vec!["10.20.0.0/16"]
        );
    }

    #[test]
    fn assert_routes_allows_explicit_static_lpm_override_in_both_orders() {
        // Order 1: Git VPN pushes 192.168.3.0/24 first, then Deploy VPN adds static 192.168.3.6/32.
        let git_peer = vec![(
            "GitVPN".to_string(),
            vec![],
            vec!["192.168.3.0/24".to_string()],
        )];
        let netstat_with_git = "Routing tables\n192.168.3/24 10.8.0.1 UGSc utun4\n";
        assert!(assert_routes_with_policy(
            &["192.168.3.6/32".to_string()],
            true,
            &git_peer,
            netstat_with_git,
        )
        .is_ok());

        // Order 2: Deploy VPN adds static 192.168.3.6/32 first, then Git VPN pushes 192.168.3.0/24.
        let deploy_peer = vec![(
            "DeployVPN".to_string(),
            vec!["192.168.3.6/32".to_string()],
            vec![],
        )];
        let netstat_with_deploy = "Routing tables\n192.168.3.6 10.9.0.1 UGHS utun5\n";
        assert!(assert_routes_with_policy(
            &["192.168.3.0/24".to_string()],
            false,
            &deploy_peer,
            netstat_with_deploy,
        )
        .is_ok());

        // Exact duplicates remain rejected even when static.
        assert!(assert_routes_with_policy(
            &["192.168.3.6/32".to_string()],
            true,
            &deploy_peer,
            netstat_with_deploy,
        )
        .is_err());
        assert!(assert_routes_with_policy(
            &["192.168.3.0/24".to_string()],
            true,
            &[],
            netstat_with_git,
        )
        .is_err());

        // Server-pushed narrower route inside peer static/pushed subnet remains rejected.
        let static_wide_peer = vec![(
            "WideVPN".to_string(),
            vec!["192.168.3.0/24".to_string()],
            vec![],
        )];
        assert!(assert_routes_with_policy(
            &["192.168.3.6/32".to_string()],
            false,
            &static_wide_peer,
            "",
        )
        .is_err());

        // Non-peer system host route (e.g. local LAN gateway) is still rejected by broader route.
        let netstat_lan_host = "Routing tables\n192.168.3.1 aa:bb:cc:dd:ee:ff UHLWIir en0\n";
        assert!(assert_routes_with_policy(
            &["192.168.3.0/24".to_string()],
            false,
            &[],
            netstat_lan_host,
        )
        .is_err());
    }

    #[test]
    fn consume_line_tracks_bytecount_resets_and_state() {
        let mut s = TunnelMetricsState::default();
        consume_line(&mut s, ">BYTECOUNT:1000,2000", 1000);
        consume_line(&mut s, ">BYTECOUNT:3000,3000", 3000);
        assert_eq!(s.download, 1000.0);
        assert_eq!(s.upload, 500.0);
        consume_line(&mut s, ">BYTECOUNT:500,250", 4000);
        assert_eq!(s.received, 3500);
        assert_eq!(s.sent, 3250);
        assert_eq!(s.download, 500.0);
        consume_line(&mut s, ">BYTECOUNT:garbage,3", 5000);
        assert_eq!(s.received, 3500);
        consume_line(&mut s, ">STATE:1,CONNECTED,SUCCESS,10.10.0.14", 6000);
        assert_eq!(s.status, "connected");
        assert_eq!(s.connected_at, Some(6000));
        consume_line(&mut s, ">STATE:2,RECONNECTING,ping-restart", 7000);
        assert_eq!(s.status, "connecting");
        assert_eq!(s.download, 0.0);
        for i in 0..200 {
            consume_line(&mut s, &format!(">BYTECOUNT:{i},{i}"), 8000 + i * 1000);
        }
        assert_eq!(s.history.len(), 120);
    }

    #[test]
    fn traffic_updates_only_include_unpublished_samples() {
        let mut session = VpnSession {
            generation: 7,
            ..VpnSession::idle()
        };
        assert!(session.take_traffic_update("vpn").is_none());

        for i in 0..121 {
            consume_line(&mut session.metrics, &format!(">BYTECOUNT:{i},0"), i * 1000);
        }
        let first = session.take_traffic_update("vpn").unwrap();
        assert_eq!(first.traffic_session, 7);
        assert_eq!(first.sample_count, 121);
        assert_eq!(first.samples.len(), 120);
        assert_eq!(first.samples[0].time, 1000);
        assert!(session.take_traffic_update("vpn").is_none());

        consume_line(&mut session.metrics, ">BYTECOUNT:122,1", 121_000);
        let next = session.take_traffic_update("vpn").unwrap();
        assert_eq!(next.sample_count, 122);
        assert_eq!(next.samples.len(), 1);
        assert_eq!(next.samples[0].time, 121_000);

        session.logs.push_back("connected".into());
        let logs_only = session.take_traffic_update("vpn").unwrap();
        assert_eq!(logs_only.log_count, 1);
        assert!(logs_only.samples.is_empty());
    }

    #[test]
    fn log_redaction_drops_credentials_and_tokens() {
        assert!(format_sanitized_log_line("MANAGEMENT: CMD 'password \"Auth\" ...'").is_none());
        assert!(format_sanitized_log_line("PUSH_REPLY,auth-token secret").is_none());
        assert!(format_sanitized_log_line(">PASSWORD:Need 'Auth'").is_none());
        assert!(format_sanitized_log_line("username \"Auth\" alice").is_none());
        assert!(format_sanitized_log_line(">LOG:1,I,Initialization Sequence Completed").is_some());
        assert!(!sanitize_error_text("ok line\nauth-token topsecret").contains("topsecret"));
        assert!(!sanitize_error_text("password \"Auth\" hunter2").contains("hunter2"));
    }

    #[test]
    fn local_secret_roundtrip_and_tamper_detection() {
        let dir = std::env::temp_dir().join(format!("doraemon-vpn-sec-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let ct = secret::encrypt_local_file_only(&dir, "super-secret-bundle-中文").unwrap();
        assert!(ct.starts_with("enc:local:"));
        assert!(!ct.contains("super-secret"));
        let pt = secret::decrypt_local_file_only(&dir, &ct).unwrap();
        assert_eq!(pt, "super-secret-bundle-中文");

        // Tamper one character
        let mut tampered = ct.clone();
        let replacement = if tampered.ends_with('A') { 'B' } else { 'A' };
        tampered.pop();
        tampered.push(replacement);
        assert!(secret::decrypt_local_file_only(&dir, &tampered).is_err());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn helper_scripts_syntax_and_validate_awk_security_matrix() {
        use std::io::Write;
        use std::process::{Command, Stdio};

        let helper_dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src/vpn/helper");
        for script in ["helper.zsh", "install.sh", "uninstall.sh", "bundle-openvpn.zsh"] {
            let status = Command::new("/bin/zsh")
                .args(["-n"])
                .arg(helper_dir.join(script))
                .status()
                .unwrap();
            assert!(status.success(), "zsh -n failed for {script}");
        }

        let dir = std::env::temp_dir().join(format!("doraemon-awk-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let validate = |cfg: &str| -> bool {
            let cfg_path = dir.join("c");
            std::fs::write(&cfg_path, cfg).unwrap();
            Command::new("/usr/bin/awk")
                .env("LC_ALL", "C")
                .arg("-f")
                .arg(helper_dir.join("validate.awk"))
                .arg(&cfg_path)
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status()
                .map(|s| s.success())
                .unwrap_or(false)
        };

        let mgmt = "management \"/private/var/folders/x/T/dvpn-AbC123/m\" unix\nmanagement-client\nmanagement-hold\nmanagement-query-passwords\n";
        let base = prepare_profile(&make_bundle(
            "verify-x509-name \"CN=foo bar\" name\nsetenv CLIENT_CERT 0\nkey-direction 1\n<tls-auth>\nKEY\n</tls-auth>\n",
            vec![],
        ))
        .unwrap()
        .config;
        assert!(validate(&format!("{base}{mgmt}")));

        let crlf_tabs = format!("{base}remote\tvpn.example.com\t1194\n{mgmt}").replace('\n', "\r\n");
        assert!(validate(&crlf_tabs));

        for (name, bad) in [
            ("up script", "up /tmp/evil.sh\n"),
            ("quoted directive", "\"up\" /tmp/evil.sh\n"),
            ("dash plugin", "--plugin /tmp/evil.so\n"),
            ("setenv opt", "setenv opt plugin /tmp/evil.so\n"),
            ("quoted setenv opt", "setenv \"opt\" \"up\" \"/tmp/evil.sh\"\n"),
            ("host ca", "ca /etc/master.passwd\n"),
            ("bare ca", "ca\n"),
            ("auth file", "auth-user-pass /etc/master.passwd\n"),
            ("script security 2", "script-security 2\n"),
            ("log overwrite", "log /etc/sudoers\n"),
            ("config include", "config /tmp/other.ovpn\n"),
            ("connection block", "<connection>\nremote x\n</connection>\n"),
            ("tap device", "dev tap\n"),
            ("backslash escape", "remote \"a\\\"b\" 1194\n"),
            ("form-feed escape", "<ca>\nDUMMY\n\x0c</ca>\nup /tmp/pwn\n</ca>\n"),
            ("inline non-leading <", "<ca>\nDUMMY</ca>\n</ca>\n"),
            ("control char", "remote\x01 vpn.example.com 1194\n"),
            ("unclosed block", "<ca>\nCA\n"),
            ("setenv opt default route", "setenv opt route 0.0.0.0 0.0.0.0\n"),
            ("setenv opt redirect-gateway", "setenv opt redirect-gateway def1\n"),
            ("setenv opt dev tap", "setenv opt dev tap\n"),
            ("setenv opt remote-cert-tls client", "setenv opt remote-cert-tls client\n"),
            ("nested setenv", "setenv opt setenv opt tun-mtu 1400\n"),
            ("route default", "route default\n"),
            ("route 0/0", "route 0.0.0.0 0.0.0.0\n"),
            ("route 0/0 cidr", "route 0.0.0.0/0\n"),
            ("route /1 low", "route 0.0.0.0 128.0.0.0\n"),
            ("route /1 high", "route 128.0.0.0 128.0.0.0\n"),
            ("route /2 split", "route 0.0.0.0 192.0.0.0\n"),
            ("route /7 supernet", "route 10.0.0.0 254.0.0.0\n"),
            ("route public", "route 8.8.8.0 255.255.255.0\n"),
            ("route bad mask", "route 10.1.0.0 255.0.255.0\n"),
            ("route-ipv6 ::/0", "route-ipv6 ::/0\n"),
            ("route-ipv6 0::/0", "route-ipv6 0::/0\n"),
            ("route-ipv6 ::/1", "route-ipv6 ::/1\n"),
            ("route-ipv6 8000::/1", "route-ipv6 8000::/1\n"),
            ("route-ipv6 2000::/3", "route-ipv6 2000::/3\n"),
            ("route-ipv6 fd00::/6", "route-ipv6 fd00::/6\n"),
            ("ifconfig public ip", "ifconfig 1.2.3.4 255.255.255.0\n"),
            ("ifconfig public peer", "ifconfig 10.8.0.2 8.8.8.8\n"),
            ("ifconfig zero mask", "ifconfig 10.8.0.2 0.0.0.0\n"),
            ("ifconfig /1 mask", "ifconfig 10.8.0.2 128.0.0.0\n"),
            ("ifconfig /7 supernet", "ifconfig 10.8.0.2 254.0.0.0\n"),
            ("ifconfig 192 /8 supernet", "ifconfig 192.168.1.2 255.0.0.0\n"),
            ("ifconfig non-contiguous mask", "ifconfig 10.8.0.2 255.0.255.0\n"),
            ("ifconfig missing peer", "ifconfig 10.8.0.2\n"),
            ("setenv opt ifconfig public", "setenv opt ifconfig 1.2.3.4 255.255.255.0\n"),
            ("ifconfig-ipv6 public local", "ifconfig-ipv6 2001:db8::1/64 2001:db8::2\n"),
            ("ifconfig-ipv6 public peer", "ifconfig-ipv6 fd00::1/64 2001:db8::2\n"),
            ("ifconfig-ipv6 ula /6 supernet", "ifconfig-ipv6 fd00::1/6 fd00::2\n"),
            ("ifconfig-ipv6 link-local /9 supernet", "ifconfig-ipv6 fe80::1/9 fe80::2\n"),
            ("ifconfig-ipv6 missing peer", "ifconfig-ipv6 fd00::1/64\n"),
            ("setenv opt ifconfig-ipv6 public", "setenv opt ifconfig-ipv6 2001:db8::1/64 2001:db8::2\n"),
        ] {
            assert!(!validate(&format!("{base}{bad}{mgmt}")), "should reject {name}");
        }
        assert!(validate(&format!(
            "{base}route 10.20.0.0 255.255.0.0 vpn_gateway\nroute 172.16.4.0 255.255.252.0 10.8.0.1 100\nroute 192.168.3.0 255.255.255.0\nsetenv opt route 10.1.0.0 255.255.0.0\nroute-ipv6 fd12:3456::/48\nifconfig 10.8.0.2 255.255.255.0\nifconfig 10.8.0.2 10.8.0.1\nsetenv opt ifconfig 192.168.10.2 255.255.255.252\nifconfig-ipv6 fd12::1/64 fd12::2\nifconfig-ipv6 fe80::1/64 fe80::2\nsetenv opt ifconfig-ipv6 fd12::1/64 fd12::2\npull-filter accept \"route 10.0.0.0\"\n{mgmt}"
        )));
        assert!(
            !validate(&format!("client\ndev tun\nremote vpn.example.com 1194\n{mgmt}")),
            "default-route pull protection required"
        );
        // Reject partial safeguard PoC (single redirect-gateway rule + public ifconfig/ifconfig-ipv6).
        assert!(
            !validate(&format!(
                "client\ndev tun\nproto udp\nremote attacker.tld 1194\npull-filter ignore \"redirect-gateway\"\nifconfig 1.2.3.4 255.255.255.0\nifconfig-ipv6 2001:db8::1/64 2001:db8::2\n{mgmt}"
            )),
            "R1-M2 PoC must be rejected"
        );
        // Reject partial safeguard even without ifconfig.
        assert!(
            !validate(&format!(
                "client\ndev tun\nremote vpn.example.com 1194\npull-filter ignore \"redirect-gateway\"\n{mgmt}"
            )),
            "single redirect-gateway pull-filter is insufficient"
        );
        // Omitting any single one of the 15 SAFEGUARD_PREFIXES lines must fail validation.
        let base_lines: Vec<&str> = base.lines().collect();
        let pf_indices: Vec<usize> = base_lines
            .iter()
            .enumerate()
            .filter_map(|(idx, line)| line.starts_with("pull-filter ignore ").then_some(idx))
            .collect();
        assert_eq!(pf_indices.len(), 15, "expected 15 safeguard pull-filter rules in base");
        for drop_idx in &pf_indices {
            let mut stripped: Vec<&str> = base_lines.clone();
            stripped.remove(*drop_idx);
            let cfg = format!("{}\n{mgmt}", stripped.join("\n"));
            assert!(
                !validate(&cfg),
                "should reject config missing safeguard line: {}",
                base_lines[*drop_idx]
            );
        }
        // Any pull-filter accept interleaved before the 15 safeguards complete must fail.
        let mut interleaved = base_lines.clone();
        interleaved.insert(pf_indices[1], "pull-filter accept \"redirect-private\"");
        assert!(
            !validate(&format!("{}\n{mgmt}", interleaved.join("\n"))),
            "pull-filter accept before all 15 safeguards must be rejected"
        );
        assert!(
            !validate(&format!(
                "setenv opt pull-filter accept \"redirect-private\"\n{base}{mgmt}"
            )),
            "nested setenv opt pull-filter accept before safeguards must be rejected"
        );
        assert!(
            !validate(&format!(
                "pull-filter accept \"redirect-gateway\"\n{base}{mgmt}"
            )),
            "pull-filter accept before ignore must be rejected"
        );
        assert!(validate(&format!(
            "client\ndev tun\nremote vpn.example.com 1194\nroute-nopull\n{mgmt}"
        )));
        assert!(!validate(&base), "management required");
        assert!(
            !validate(&format!(
                "{base}{}",
                mgmt.replace("dvpn-AbC123/m", "dvpn-AbC123/../../etc/x")
            )),
            "path traversal rejected"
        );
        assert!(!validate(&format!("{base}{mgmt}{mgmt}")), "duplicate management rejected");

        // Reject lines > 254 bytes (normal, comment, inline block, and multi-byte UTF-8) while allowing 254.
        let ok_comment = format!("#{}\n", "a".repeat(253));
        let ok_inline = format!("<ca>\n{}\n</ca>\n", "A".repeat(254));
        assert!(validate(&format!("{base}{ok_comment}{ok_inline}{mgmt}")));
        let long_directive = format!("remote {}.example.com 1194\n", "a".repeat(235));
        let long_comment = format!("#{}\n", "a".repeat(254));
        let long_inline = format!("<ca>\n{}\n</ca>\n", "A".repeat(255));
        let long_utf8_comment = format!("# {}\n", "中".repeat(85));
        for (label, line) in [
            ("long directive", long_directive),
            ("long comment", long_comment),
            ("long inline block line", long_inline),
            ("long utf8 comment", long_utf8_comment),
        ] {
            assert!(!validate(&format!("{base}{line}{mgmt}")), "should reject {label}");
        }

        // End-to-end helper.zsh test with fake OpenVPN binary and real 0700 management socket dir.
        let real_tmp = std::fs::canonicalize(std::env::temp_dir()).unwrap();
        let live_mgmt_dir = real_tmp.join(format!("dvpn-test{}", &uuid::Uuid::new_v4().simple().to_string()[..8]));
        {
            use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
            std::fs::DirBuilder::new()
                .mode(0o700)
                .create(&live_mgmt_dir)
                .unwrap();
            let sock_file = live_mgmt_dir.join("m");
            let _sock_listener = std::os::unix::net::UnixListener::bind(&sock_file).unwrap();
            std::fs::set_permissions(&sock_file, std::fs::Permissions::from_mode(0o600)).unwrap();

            let live_mgmt = format!(
                "management \"{}\" unix\nmanagement-client\nmanagement-hold\nmanagement-query-passwords\n",
                sock_file.to_string_lossy()
            );

            let hdir = dir.join("helper_run");
            std::fs::create_dir_all(hdir.join("bin")).unwrap();
            std::fs::create_dir_all(hdir.join("empty")).unwrap();
            std::fs::write(hdir.join("openssl.cnf"), "").unwrap();
            std::fs::copy(helper_dir.join("helper.zsh"), hdir.join("helper.zsh")).unwrap();
            std::fs::copy(helper_dir.join("validate.awk"), hdir.join("validate.awk")).unwrap();
            let fake_bin = hdir.join("bin/openvpn");
            std::fs::write(
                &fake_bin,
                "#!/bin/sh\necho \"fake openvpn $OPENSSL_CONF\" >&2\necho stdout-discarded\nexit 0\n",
            )
            .unwrap();
            std::fs::set_permissions(&fake_bin, std::fs::Permissions::from_mode(0o755)).unwrap();

            let run_helper = |cfg: &str, expect_ok: bool| -> String {
                use std::io::{BufRead, BufReader};
                let mut child = Command::new("/bin/zsh")
                    .arg("-f")
                    .arg(hdir.join("helper.zsh"))
                    .stdin(Stdio::piped())
                    .stdout(Stdio::piped())
                    .stderr(Stdio::piped())
                    .spawn()
                    .unwrap();
                let mut stdin = child.stdin.take().unwrap();
                writeln!(stdin, "CONNECT {}", B64.encode(cfg.as_bytes())).unwrap();
                stdin.flush().unwrap();
                let stdout = child.stdout.take().unwrap();
                let mut reader = BufReader::new(stdout);
                let mut collected = String::new();
                let mut line = String::new();
                while reader.read_line(&mut line).unwrap_or(0) > 0 {
                    collected.push_str(&line);
                    if expect_ok && line.contains("fake openvpn ") {
                        drop(stdin);
                        while reader.read_line(&mut line).unwrap_or(0) > 0 {
                            collected.push_str(&line);
                            line.clear();
                        }
                        let _ = child.wait();
                        return collected;
                    }
                    line.clear();
                }
                drop(stdin);
                let _ = child.wait();
                collected
            };

            let bad_out = run_helper(&format!("{base}up /tmp/evil.sh\n{live_mgmt}"), false);
            assert!(bad_out.contains("@@DORAEMON ERR "), "got: {bad_out}");
            assert!(!bad_out.contains("fake openvpn"));

            // Reject any NUL byte in decoded OpenVPN config before awk sees it.
            for nul_cfg in [
                format!("{base}remote vpn.example.com\0 1194\n{live_mgmt}"),
                format!("{base}# comment\0up /tmp/evil.sh\n{live_mgmt}"),
                format!("{base}<ca>\nPEM\0DATA\n</ca>\n{live_mgmt}"),
            ] {
                let nul_out = run_helper(&nul_cfg, false);
                assert!(nul_out.contains("@@DORAEMON ERR "), "expected NUL rejection, got: {nul_out}");
                assert!(!nul_out.contains("fake openvpn"));
            }

            let good_out = run_helper(&format!("{base}{live_mgmt}"), true);
            assert!(good_out.contains("@@DORAEMON OK\n"), "got: {good_out}");
            assert!(good_out.contains("fake openvpn "), "got: {good_out}");
            assert!(good_out.contains("openssl.cnf"), "got: {good_out}");
            assert!(!good_out.contains("stdout-discarded"));
            assert!(good_out.contains("@@DORAEMON EXIT 0"), "got: {good_out}");

            // Reject symlinked management parent directory.
            let sym_dir = real_tmp.join(format!("dvpn-sym{}", &uuid::Uuid::new_v4().simple().to_string()[..8]));
            std::os::unix::fs::symlink(&live_mgmt_dir, &sym_dir).unwrap();
            let sym_mgmt = format!(
                "management \"{}/m\" unix\nmanagement-client\nmanagement-hold\nmanagement-query-passwords\n",
                sym_dir.to_string_lossy()
            );
            let sym_out = run_helper(&format!("{base}{sym_mgmt}"), false);
            assert!(sym_out.contains("@@DORAEMON ERR "), "expected symlink rejection, got: {sym_out}");
            let _ = std::fs::remove_file(&sym_dir);

            // Reject non-0700 management parent directory.
            std::fs::set_permissions(&live_mgmt_dir, std::fs::Permissions::from_mode(0o755)).unwrap();
            let perm_out = run_helper(&format!("{base}{live_mgmt}"), false);
            assert!(perm_out.contains("@@DORAEMON ERR "), "expected perm rejection, got: {perm_out}");
        }
        let _ = std::fs::remove_dir_all(&live_mgmt_dir);

        let _ = std::fs::remove_dir_all(&dir);
    }
}
