use crate::models::{AppSettings, CaptureSnapshot, PinItem, RenamePair};
use rusqlite::{params, Connection};
use std::collections::HashMap;
use std::path::PathBuf;
use std::process::Child;
use std::sync::atomic::{AtomicBool, AtomicIsize, Ordering};
use std::sync::{Arc, Mutex, RwLock};

pub struct Database {
    pub conn: Mutex<Connection>,
    pub data_dir: PathBuf,
    pub images_dir: PathBuf,
    pub sync_trash_dir: PathBuf,
    pub sync_partial_dir: PathBuf,
    settings_cache: RwLock<Option<AppSettings>>,
    settings_corrupt: AtomicBool,
}

#[cfg(unix)]
fn set_unix_mode(path: &std::path::Path, mode: u32) {
    use std::os::unix::fs::PermissionsExt;
    if let Ok(meta) = std::fs::metadata(path) {
        let mut perms = meta.permissions();
        if perms.mode() & 0o777 != mode {
            perms.set_mode(mode);
            if let Err(e) = std::fs::set_permissions(path, perms) {
                eprintln!("[doraemon][db] failed to set permissions on {}: {e}", path.display());
            }
        }
    }
}

/// Builds a `std::process::Command` that suppresses console window flashes on Windows GUI builds.
pub fn hidden_command<S: AsRef<std::ffi::OsStr>>(program: S) -> std::process::Command {
    #[allow(unused_mut)]
    let mut cmd = std::process::Command::new(program);
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000);
    }
    cmd
}

pub fn default_device_name() -> String {
    #[cfg(target_os = "macos")]
    if let Ok(out) = std::process::Command::new("scutil")
        .args(["--get", "ComputerName"])
        .output()
    {
        if out.status.success() {
            let name = String::from_utf8_lossy(&out.stdout).trim().to_string();
            if !name.is_empty() {
                return name;
            }
        }
    }
    #[cfg(target_os = "windows")]
    if let Ok(name) = std::env::var("COMPUTERNAME") {
        let trimmed = name.trim().to_string();
        if !trimmed.is_empty() {
            return trimmed;
        }
    }
    #[cfg(not(target_os = "windows"))]
    if let Ok(out) = std::process::Command::new("hostname").arg("-s").output() {
        if out.status.success() {
            let name = String::from_utf8_lossy(&out.stdout).trim().to_string();
            if !name.is_empty() {
                return name;
            }
        }
    }
    std::env::var("HOSTNAME")
        .or_else(|_| std::env::var("COMPUTERNAME"))
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| format!("Doraemon-{}", std::env::consts::OS))
}

impl Database {
    pub fn open(data_dir: PathBuf) -> Result<Self, String> {
        let images_dir = data_dir.join("clipboard_images");
        let sync_trash_dir = data_dir.join("sync_trash");
        let sync_partial_dir = data_dir.join("sync_partial");
        std::fs::create_dir_all(&images_dir)
            .map_err(|e| format!("Failed to create app data dir: {e}"))?;
        std::fs::create_dir_all(&sync_trash_dir)
            .map_err(|e| format!("Failed to create sync trash dir: {e}"))?;
        std::fs::create_dir_all(&sync_partial_dir)
            .map_err(|e| format!("Failed to create sync partial dir: {e}"))?;

        #[cfg(unix)]
        for dir in [&data_dir, &images_dir, &sync_trash_dir, &sync_partial_dir] {
            set_unix_mode(dir, 0o700);
        }

        let db_path = data_dir.join("doraemon.db");
        let conn = Connection::open(&db_path)
            .map_err(|e| format!("Failed to open SQLite database: {e}"))?;

        conn.execute_batch(
            "
            PRAGMA busy_timeout = 5000;
            PRAGMA journal_mode = WAL;
            PRAGMA synchronous = NORMAL;
            PRAGMA foreign_keys = ON;

            CREATE TABLE IF NOT EXISTS settings (
                key TEXT PRIMARY KEY,
                value TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS clipboard_items (
                id TEXT PRIMARY KEY,
                kind TEXT NOT NULL,
                content TEXT NOT NULL,
                preview TEXT NOT NULL,
                image_path TEXT,
                image_width INTEGER,
                image_height INTEGER,
                source_app TEXT,
                hash TEXT NOT NULL UNIQUE,
                pinned INTEGER NOT NULL DEFAULT 0,
                char_count INTEGER NOT NULL DEFAULT 0,
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_clip_updated ON clipboard_items(pinned DESC, updated_at DESC);

            CREATE TABLE IF NOT EXISTS color_history (
                id TEXT PRIMARY KEY,
                hex TEXT NOT NULL,
                label TEXT,
                created_at INTEGER NOT NULL
            );

            CREATE TABLE IF NOT EXISTS snippets (
                id TEXT PRIMARY KEY,
                title TEXT NOT NULL,
                keyword TEXT NOT NULL DEFAULT '',
                category TEXT NOT NULL DEFAULT '通用',
                content TEXT NOT NULL,
                use_count INTEGER NOT NULL DEFAULT 0,
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL
            );

            CREATE TABLE IF NOT EXISTS sticky_notes (
                id TEXT PRIMARY KEY,
                title TEXT NOT NULL,
                content TEXT NOT NULL,
                color TEXT NOT NULL DEFAULT 'yellow',
                pinned INTEGER NOT NULL DEFAULT 0,
                opacity REAL NOT NULL DEFAULT 1.0,
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL
            );

            CREATE TABLE IF NOT EXISTS translation_history (
                id TEXT PRIMARY KEY,
                source_lang TEXT NOT NULL,
                target_lang TEXT NOT NULL,
                source_text TEXT NOT NULL,
                translated_text TEXT NOT NULL,
                provider TEXT NOT NULL,
                created_at INTEGER NOT NULL
            );

            CREATE TABLE IF NOT EXISTS pomodoro_sessions (
                id TEXT PRIMARY KEY,
                kind TEXT NOT NULL,
                duration_minutes INTEGER NOT NULL,
                day TEXT NOT NULL,
                created_at INTEGER NOT NULL
            );

            CREATE TABLE IF NOT EXISTS hosts_profiles (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                content TEXT NOT NULL,
                enabled INTEGER NOT NULL DEFAULT 0,
                updated_at INTEGER NOT NULL
            );

            CREATE TABLE IF NOT EXISTS sync_peers (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                tailscale_node_id TEXT,
                address TEXT NOT NULL,
                port INTEGER NOT NULL DEFAULT 39421,
                shared_token TEXT NOT NULL,
                last_seen_at INTEGER,
                created_at INTEGER NOT NULL
            );

            CREATE TABLE IF NOT EXISTS sync_folders (
                id TEXT PRIMARY KEY,
                peer_id TEXT NOT NULL REFERENCES sync_peers(id) ON DELETE CASCADE,
                name TEXT NOT NULL,
                local_path TEXT NOT NULL,
                mode TEXT NOT NULL DEFAULT 'bidirectional',
                conflict_policy TEXT NOT NULL DEFAULT 'keep_both',
                ignore_patterns TEXT NOT NULL DEFAULT '[]',
                watch_enabled INTEGER NOT NULL DEFAULT 1,
                interval_secs INTEGER NOT NULL DEFAULT 300,
                paused INTEGER NOT NULL DEFAULT 0,
                last_sync_at INTEGER,
                last_status TEXT NOT NULL DEFAULT 'idle',
                last_error TEXT,
                created_at INTEGER NOT NULL
            );

            CREATE TABLE IF NOT EXISTS sync_manifest (
                folder_id TEXT NOT NULL REFERENCES sync_folders(id) ON DELETE CASCADE,
                rel_path TEXT NOT NULL,
                entry_type TEXT NOT NULL DEFAULT 'file',
                size INTEGER NOT NULL DEFAULT 0,
                mtime_ms INTEGER NOT NULL DEFAULT 0,
                sha256 TEXT NOT NULL DEFAULT '',
                executable INTEGER NOT NULL DEFAULT 0,
                synced_at INTEGER NOT NULL,
                PRIMARY KEY (folder_id, rel_path)
            );

            CREATE TABLE IF NOT EXISTS sync_conflicts (
                id TEXT PRIMARY KEY,
                folder_id TEXT NOT NULL REFERENCES sync_folders(id) ON DELETE CASCADE,
                rel_path TEXT NOT NULL,
                conflict_path TEXT NOT NULL,
                created_at INTEGER NOT NULL,
                UNIQUE(folder_id, conflict_path)
            );

            CREATE TABLE IF NOT EXISTS sync_trash (
                id TEXT PRIMARY KEY,
                folder_id TEXT NOT NULL,
                folder_name TEXT NOT NULL,
                rel_path TEXT NOT NULL,
                trash_path TEXT NOT NULL,
                size INTEGER NOT NULL DEFAULT 0,
                deleted_at INTEGER NOT NULL,
                reason TEXT NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_sync_trash_time ON sync_trash(deleted_at DESC);

            CREATE TABLE IF NOT EXISTS sync_logs (
                id TEXT PRIMARY KEY,
                folder_id TEXT NOT NULL,
                level TEXT NOT NULL,
                action TEXT NOT NULL,
                rel_path TEXT,
                bytes INTEGER NOT NULL DEFAULT 0,
                detail TEXT,
                created_at INTEGER NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_sync_logs_folder_time ON sync_logs(folder_id, created_at DESC);

            CREATE TABLE IF NOT EXISTS vpn_profiles (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                routes_json TEXT NOT NULL DEFAULT '[]',
                auto_reconnect INTEGER NOT NULL DEFAULT 1,
                auto_connect INTEGER NOT NULL DEFAULT 1,
                warnings_json TEXT NOT NULL DEFAULT '[]',
                encrypted_bundle TEXT NOT NULL,
                updated_at INTEGER NOT NULL
            );

            CREATE TABLE IF NOT EXISTS translation_cache (
                cache_key TEXT PRIMARY KEY,
                target_lang TEXT NOT NULL,
                model_key TEXT NOT NULL,
                source_text TEXT NOT NULL,
                translated_text TEXT NOT NULL,
                updated_at INTEGER NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_translation_cache_updated ON translation_cache(updated_at DESC);
            ",
        )
        .map_err(|e| format!("Failed to initialize SQLite schema: {e}"))?;

        let db = Self {
            conn: Mutex::new(conn),
            data_dir,
            images_dir,
            sync_trash_dir,
            sync_partial_dir,
            settings_cache: RwLock::new(None),
            settings_corrupt: AtomicBool::new(false),
        };
        db.migrate_clipboard_columns()?;
        db.seed_defaults()?;
        db.ensure_device_identity();
        #[cfg(unix)]
        for file in [
            db_path,
            db.data_dir.join("doraemon.db-wal"),
            db.data_dir.join("doraemon.db-shm"),
        ] {
            set_unix_mode(&file, 0o600);
        }
        Ok(db)
    }

    fn migrate_clipboard_columns(&self) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare("PRAGMA table_info(clipboard_items)")
            .map_err(|e| e.to_string())?;
        let cols: Vec<String> = stmt
            .query_map([], |r| r.get::<_, String>(1))
            .map_err(|e| e.to_string())?
            .filter_map(Result::ok)
            .collect();
        drop(stmt);

        if !cols.iter().any(|c| c == "source_bundle") {
            conn.execute("ALTER TABLE clipboard_items ADD COLUMN source_bundle TEXT", [])
                .map_err(|e| format!("Failed migrating clipboard_items.source_bundle: {e}"))?;
        }
        if !cols.iter().any(|c| c == "byte_size") {
            conn.execute(
                "ALTER TABLE clipboard_items ADD COLUMN byte_size INTEGER NOT NULL DEFAULT 0",
                [],
            )
            .map_err(|e| format!("Failed migrating clipboard_items.byte_size: {e}"))?;
        }
        if !cols.iter().any(|c| c == "use_count") {
            conn.execute(
                "ALTER TABLE clipboard_items ADD COLUMN use_count INTEGER NOT NULL DEFAULT 0",
                [],
            )
            .map_err(|e| format!("Failed migrating clipboard_items.use_count: {e}"))?;
        }
        Ok(())
    }

    fn ensure_device_identity(&self) {
        let mut settings = self.load_settings();
        if self.settings_corrupt.load(Ordering::SeqCst) {
            return;
        }
        let mut changed = false;
        if settings.sync.device_id.trim().is_empty() {
            settings.sync.device_id = uuid::Uuid::new_v4().to_string();
            changed = true;
        }
        if settings.sync.device_name.trim().is_empty() {
            settings.sync.device_name = default_device_name();
            changed = true;
        }
        if changed {
            let _ = self.save_settings(&settings);
        }
    }

    fn seed_defaults(&self) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let already_seeded: bool = conn
            .query_row(
                "SELECT value FROM settings WHERE key = 'snippets_seeded'",
                [],
                |r| r.get::<_, String>(0),
            )
            .map(|v| v == "1")
            .unwrap_or(false);
        if already_seeded {
            return Ok(());
        }
        let count: i64 = conn
            .query_row("SELECT COUNT(*) FROM snippets", [], |r| r.get(0))
            .unwrap_or(0);
        if count == 0 {
            let now = chrono::Utc::now().timestamp_millis();
            let defaults = [
                (
                    "today-date",
                    "当前日期",
                    "date",
                    "常用",
                    "{{date}}",
                ),
                (
                    "git-commit-feat",
                    "Git Commit 模板",
                    "gfeat",
                    "开发",
                    "feat({{clipboard}}): ",
                ),
                (
                    "meeting-note",
                    "会议纪要模板",
                    "meet",
                    "办公",
                    "# 会议纪要 ({{date}})\n\n- 参会人：\n- 议题：\n- 结论与行动项：\n  - [ ] ",
                ),
            ];
            for (id, title, keyword, category, content) in defaults {
                let _ = conn.execute(
                    "INSERT OR IGNORE INTO snippets (id, title, keyword, category, content, use_count, created_at, updated_at)
                     VALUES (?1, ?2, ?3, ?4, ?5, 0, ?6, ?6)",
                    params![id, title, keyword, category, content, now],
                );
            }
        }
        let _ = conn.execute(
            "INSERT OR REPLACE INTO settings (key, value) VALUES ('snippets_seeded', '1')",
            [],
        );
        Ok(())
    }

    fn read_settings_from_conn(
        &self,
        conn: &Connection,
    ) -> Result<(AppSettings, Option<String>), String> {
        let raw = match conn.query_row(
            "SELECT value FROM settings WHERE key = 'app_settings'",
            [],
            |r| r.get::<_, String>(0),
        ) {
            Ok(s) => Some(s),
            Err(rusqlite::Error::QueryReturnedNoRows) => None,
            Err(e) => return Err(e.to_string()),
        };
        match raw {
            Some(s) => match serde_json::from_str::<AppSettings>(&s) {
                Ok(mut settings) => {
                    // Backfill newly introduced shortcut keys for existing configs without overriding explicitly cleared ("") bindings.
                    for (k, v) in AppSettings::default().shortcuts {
                        settings.shortcuts.entry(k).or_insert(v);
                    }
                    self.settings_corrupt.store(false, Ordering::SeqCst);
                    Ok((settings, Some(s)))
                }
                Err(e) => {
                    eprintln!(
                        "[doraemon][db] failed to parse app_settings JSON ({e}); preserving raw value in app_settings_corrupt_backup"
                    );
                    let _ = conn.execute(
                        "INSERT OR IGNORE INTO settings (key, value) VALUES ('app_settings_corrupt_backup', ?1)",
                        params![s],
                    );
                    self.settings_corrupt.store(true, Ordering::SeqCst);
                    Ok((AppSettings::default(), Some(s)))
                }
            },
            None => {
                self.settings_corrupt.store(false, Ordering::SeqCst);
                Ok((AppSettings::default(), None))
            }
        }
    }

    pub fn invalidate_settings_cache(&self) {
        if let Ok(mut cache) = self.settings_cache.write() {
            *cache = None;
        }
    }

    pub fn get_or_create_translate_bridge_token(&self) -> Result<String, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        if let Ok(existing) = conn.query_row(
            "SELECT value FROM settings WHERE key = 'translate_bridge_token'",
            [],
            |row| row.get::<_, String>(0),
        ) {
            let trimmed = existing.trim();
            if trimmed.len() >= 32 {
                return Ok(trimmed.to_string());
            }
        }
        use ring::rand::{SecureRandom, SystemRandom};
        let mut bytes = [0u8; 32];
        SystemRandom::new()
            .fill(&mut bytes)
            .map_err(|_| "生成本地桥接密钥失败".to_string())?;
        let token = hex::encode(bytes);
        conn.execute(
            "INSERT OR REPLACE INTO settings (key, value) VALUES ('translate_bridge_token', ?1)",
            params![token],
        )
        .map_err(|e| format!("保存本地桥接密钥失败: {e}"))?;
        Ok(token)
    }

    pub fn get_translate_extension_dir(&self) -> Option<String> {
        let conn = self.conn.lock().ok()?;
        let val: String = conn
            .query_row(
                "SELECT value FROM settings WHERE key = 'translate_extension_dir'",
                [],
                |row| row.get(0),
            )
            .ok()?;
        let trimmed = val.trim();
        if trimmed.is_empty() {
            None
        } else {
            Some(trimmed.to_string())
        }
    }

    pub fn set_translate_extension_dir(&self, dir: &str) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "INSERT OR REPLACE INTO settings (key, value) VALUES ('translate_extension_dir', ?1)",
            params![dir.trim()],
        )
        .map_err(|e| format!("保存扩展导出目录失败: {e}"))?;
        Ok(())
    }

    pub fn translation_cache_key(target_lang: &str, model_key: &str, source_text: &str) -> String {
        use sha2::{Digest, Sha256};
        let mut hasher = Sha256::new();
        hasher.update(target_lang.trim().as_bytes());
        hasher.update([0u8]);
        hasher.update(model_key.trim().as_bytes());
        hasher.update([0u8]);
        hasher.update(source_text.trim().as_bytes());
        hex::encode(hasher.finalize())
    }

    pub fn lookup_translation_cache(
        &self,
        target_lang: &str,
        model_key: &str,
        sources: &[String],
    ) -> HashMap<String, String> {
        let mut out = HashMap::new();
        if sources.is_empty() {
            return out;
        }
        let Ok(conn) = self.conn.lock() else {
            return out;
        };
        let Ok(mut stmt) = conn.prepare(
            "SELECT translated_text FROM translation_cache WHERE cache_key = ?1",
        ) else {
            return out;
        };
        for raw in sources {
            let trimmed = raw.trim();
            if trimmed.is_empty() || out.contains_key(trimmed) {
                continue;
            }
            let key = Self::translation_cache_key(target_lang, model_key, trimmed);
            if let Ok(translated) = stmt.query_row(params![key], |r| r.get::<_, String>(0)) {
                if !translated.trim().is_empty() {
                    out.insert(trimmed.to_string(), translated);
                }
            }
        }
        out
    }

    pub fn upsert_translation_cache(
        &self,
        target_lang: &str,
        model_key: &str,
        entries: &[(String, String)],
    ) -> Result<(), String> {
        if entries.is_empty() {
            return Ok(());
        }
        let now = chrono::Utc::now().timestamp_millis();
        let mut conn = self.conn.lock().map_err(|e| e.to_string())?;
        let tx = conn.transaction().map_err(|e| e.to_string())?;
        {
            let mut stmt = tx
                .prepare(
                    "INSERT INTO translation_cache (cache_key, target_lang, model_key, source_text, translated_text, updated_at)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6)
                     ON CONFLICT(cache_key) DO UPDATE SET
                       translated_text = excluded.translated_text,
                       updated_at = excluded.updated_at",
                )
                .map_err(|e| e.to_string())?;
            for (src, dst) in entries {
                let s = src.trim();
                let t = dst.trim();
                if s.is_empty() || t.is_empty() || s.len() > 8000 || t.len() > 16000 {
                    continue;
                }
                let key = Self::translation_cache_key(target_lang, model_key, s);
                stmt.execute(params![key, target_lang, model_key, s, t, now])
                    .map_err(|e| e.to_string())?;
            }
        }
        // Keep cache bounded at 10,000 most-recent segments.
        let _ = tx.execute(
            "DELETE FROM translation_cache WHERE cache_key IN (
                SELECT cache_key FROM translation_cache ORDER BY updated_at DESC LIMIT -1 OFFSET 10000
            )",
            [],
        );
        tx.commit().map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn count_translation_cache(&self) -> u64 {
        self.conn
            .lock()
            .ok()
            .and_then(|c| {
                c.query_row("SELECT COUNT(*) FROM translation_cache", [], |r| {
                    r.get::<_, i64>(0)
                })
                .ok()
            })
            .unwrap_or(0)
            .max(0) as u64
    }

    pub fn clear_translation_cache(&self) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute("DELETE FROM translation_cache", [])
            .map_err(|e| format!("清空翻译缓存失败: {e}"))?;
        Ok(())
    }

    pub fn load_settings(&self) -> AppSettings {
        if let Ok(cache) = self.settings_cache.read() {
            if let Some(cached) = cache.as_ref() {
                return cached.clone();
            }
        }
        let conn = match self.conn.lock() {
            Ok(c) => c,
            Err(_) => return AppSettings::default(),
        };
        if let Ok(cache) = self.settings_cache.read() {
            if let Some(cached) = cache.as_ref() {
                return cached.clone();
            }
        }
        let (settings, _) = match self.read_settings_from_conn(&conn) {
            Ok(res) => res,
            Err(e) => {
                eprintln!("[doraemon][db] failed to read app_settings: {e}");
                return AppSettings::default();
            }
        };
        if let Ok(mut cache) = self.settings_cache.write() {
            *cache = Some(settings.clone());
        }
        settings
    }

    pub fn save_settings(&self, settings: &AppSettings) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let json = serde_json::to_string(settings).map_err(|e| e.to_string())?;
        conn.execute(
            "INSERT INTO settings (key, value) VALUES ('app_settings', ?1)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            params![json],
        )
        .map_err(|e| e.to_string())?;
        self.settings_corrupt.store(false, Ordering::SeqCst);
        if let Ok(mut cache) = self.settings_cache.write() {
            *cache = Some(settings.clone());
        }
        Ok(())
    }

    pub fn update_settings<F>(&self, mutate: F) -> Result<AppSettings, String>
    where
        F: FnOnce(&mut AppSettings),
    {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let (mut settings, raw) = self.read_settings_from_conn(&conn)?;
        if self.settings_corrupt.load(Ordering::SeqCst) {
            return Err("当前配置 JSON 已损坏并已备份，为避免覆盖原配置已跳过自动写入".to_string());
        }
        mutate(&mut settings);
        let json = serde_json::to_string(&settings).map_err(|e| e.to_string())?;
        if raw.as_deref() != Some(json.as_str()) {
            conn.execute(
                "INSERT INTO settings (key, value) VALUES ('app_settings', ?1)
                 ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                params![json],
            )
            .map_err(|e| e.to_string())?;
        }
        if let Ok(mut cache) = self.settings_cache.write() {
            *cache = Some(settings.clone());
        }
        Ok(settings)
    }
}

pub struct KeepAwakeHandle {
    pub active: bool,
    pub prevent_display: bool,
    pub started_at: Option<i64>,
    pub expires_at: Option<i64>,
    pub backend: String,
    pub child: Option<Child>,
}

impl Default for KeepAwakeHandle {
    fn default() -> Self {
        Self {
            active: false,
            prevent_display: true,
            started_at: None,
            expires_at: None,
            backend: default_keep_awake_backend().to_string(),
            child: None,
        }
    }
}

impl Drop for KeepAwakeHandle {
    fn drop(&mut self) {
        if let Some(mut c) = self.child.take() {
            let _ = c.kill();
            let _ = c.wait();
        }
    }
}

fn default_keep_awake_backend() -> &'static str {
    #[cfg(target_os = "macos")]
    {
        "caffeinate"
    }
    #[cfg(target_os = "windows")]
    {
        "powershell-execution-state"
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        "systemd-inhibit"
    }
}

pub struct RecorderHandle {
    pub recording: bool,
    pub format: Option<String>,
    pub output_path: Option<String>,
    pub started_at: Option<i64>,
    pub frame_count: Arc<Mutex<u32>>,
    pub stop_flag: Arc<AtomicBool>,
    pub child: Option<Child>,
    pub worker: Option<std::thread::JoinHandle<Result<u32, String>>>,
    pub engine: String,
}

impl Default for RecorderHandle {
    fn default() -> Self {
        Self {
            recording: false,
            format: None,
            output_path: None,
            started_at: None,
            frame_count: Arc::new(Mutex::new(0)),
            stop_flag: Arc::new(AtomicBool::new(false)),
            child: None,
            worker: None,
            engine: "idle".to_string(),
        }
    }
}

impl Drop for RecorderHandle {
    fn drop(&mut self) {
        self.stop_flag
            .store(true, std::sync::atomic::Ordering::SeqCst);
        if let Some(mut c) = self.child.take() {
            let _ = c.kill();
            let _ = c.wait();
        }
    }
}

pub struct AppState {
    pub db: Arc<Database>,
    pub pins: Mutex<HashMap<String, PinItem>>,
    pub last_capture: Mutex<Option<CaptureSnapshot>>,
    pub capture_snapshots: Mutex<HashMap<String, CaptureSnapshot>>,
    pub last_clipboard_hash: Mutex<String>,
    pub clipboard_capture_suppressed: AtomicBool,
    pub clipboard_suppressed_change_count: AtomicIsize,
    pub clipboard_app_icons: Mutex<HashMap<String, Option<String>>>,
    pub ai_streams: Mutex<HashMap<String, Arc<tokio::sync::watch::Sender<bool>>>>,
    pub last_rename_undo: Mutex<Vec<RenamePair>>,
    pub keep_awake: Mutex<KeepAwakeHandle>,
    pub recorder: Mutex<RecorderHandle>,
    pub tray_status: Mutex<crate::tray::TrayStatusState>,
    pub sync_runtime: Arc<crate::sync::SyncRuntime>,
    pub vpn_runtime: Arc<crate::vpn::VpnRuntime>,
    pub translate_bridge: Arc<crate::translate_bridge::TranslateBridgeRuntime>,
}

impl AppState {
    pub fn new(db: Database) -> Self {
        Self {
            db: Arc::new(db),
            pins: Mutex::new(HashMap::new()),
            last_capture: Mutex::new(None),
            capture_snapshots: Mutex::new(HashMap::new()),
            last_clipboard_hash: Mutex::new(String::new()),
            clipboard_capture_suppressed: AtomicBool::new(false),
            clipboard_suppressed_change_count: AtomicIsize::new(-1),
            clipboard_app_icons: Mutex::new(HashMap::new()),
            ai_streams: Mutex::new(HashMap::new()),
            last_rename_undo: Mutex::new(Vec::new()),
            keep_awake: Mutex::new(KeepAwakeHandle::default()),
            recorder: Mutex::new(RecorderHandle::default()),
            tray_status: Mutex::new(crate::tray::TrayStatusState::default()),
            sync_runtime: Arc::new(crate::sync::SyncRuntime::new()),
            vpn_runtime: Arc::new(crate::vpn::VpnRuntime::new()),
            translate_bridge: Arc::new(crate::translate_bridge::TranslateBridgeRuntime::new()),
        }
    }

    pub fn shutdown(&self) {
        crate::commands::ai::stop_selection_monitor();
        crate::commands::ai::cancel_all_streams_in_map(&self.ai_streams);
        self.translate_bridge.shutdown();
        self.sync_runtime.shutdown();
        self.vpn_runtime.shutdown();
        if let Ok(mut ka) = self.keep_awake.lock() {
            if let Some(mut c) = ka.child.take() {
                let _ = c.kill();
                let _ = c.wait();
            }
            ka.active = false;
        }
        let (child, worker) = if let Ok(mut rec) = self.recorder.lock() {
            rec.stop_flag
                .store(true, std::sync::atomic::Ordering::SeqCst);
            rec.recording = false;
            (rec.child.take(), rec.worker.take())
        } else {
            (None, None)
        };
        if let Some(mut c) = child {
            crate::commands::media::stop_child_gracefully(&mut c);
        }
        if let Some(handle) = worker {
            let deadline = std::time::Instant::now() + std::time::Duration::from_secs(3);
            while !handle.is_finished() && std::time::Instant::now() < deadline {
                std::thread::sleep(std::time::Duration::from_millis(25));
            }
            if handle.is_finished() {
                let _ = handle.join();
            }
        }
    }
}

pub const KEYCHAIN_SERVICE: &str = "com.doraemon.toolbox";

#[cfg(target_os = "macos")]
extern "C" {
    fn doraemon_sel_free_str(ptr: *mut std::ffi::c_char);
    fn doraemon_keychain_set(
        service: *const std::ffi::c_char,
        account: *const std::ffi::c_char,
        secret: *const std::ffi::c_char,
    ) -> bool;
    fn doraemon_keychain_get(
        service: *const std::ffi::c_char,
        account: *const std::ffi::c_char,
    ) -> *mut std::ffi::c_char;
    fn doraemon_keychain_get_status(
        service: *const std::ffi::c_char,
        account: *const std::ffi::c_char,
        out_status: *mut i32,
    ) -> *mut std::ffi::c_char;
    fn doraemon_keychain_add_new(
        service: *const std::ffi::c_char,
        account: *const std::ffi::c_char,
        secret: *const std::ffi::c_char,
    ) -> i32;
    fn doraemon_keychain_delete(
        service: *const std::ffi::c_char,
        account: *const std::ffi::c_char,
    ) -> bool;
}

pub fn secret_storage_kind() -> &'static str {
    #[cfg(target_os = "macos")]
    {
        "keychain"
    }
    #[cfg(not(target_os = "macos"))]
    {
        "local"
    }
}

#[cfg(target_os = "macos")]
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum KeychainLookup {
    Found(String),
    NotFound,
    Error(i32),
}

#[cfg(target_os = "macos")]
pub fn keychain_get_checked(service: &str, account: &str) -> KeychainLookup {
    const ERR_SEC_PARAM: i32 = -50;
    const ERR_SEC_ITEM_NOT_FOUND: i32 = -25300;
    let Ok(svc) = std::ffi::CString::new(service) else {
        return KeychainLookup::Error(ERR_SEC_PARAM);
    };
    let Ok(acct) = std::ffi::CString::new(account) else {
        return KeychainLookup::Error(ERR_SEC_PARAM);
    };
    let mut status: i32 = 0;
    unsafe {
        let ptr = doraemon_keychain_get_status(svc.as_ptr(), acct.as_ptr(), &mut status);
        if !ptr.is_null() {
            let s = std::ffi::CStr::from_ptr(ptr).to_string_lossy().into_owned();
            doraemon_sel_free_str(ptr);
            if status == 0 {
                return KeychainLookup::Found(s);
            }
        }
    }
    if status == ERR_SEC_ITEM_NOT_FOUND {
        KeychainLookup::NotFound
    } else {
        KeychainLookup::Error(status)
    }
}

#[cfg(target_os = "macos")]
pub fn keychain_add_new(service: &str, account: &str, secret: &str) -> Result<(), i32> {
    const ERR_SEC_PARAM: i32 = -50;
    let Ok(svc) = std::ffi::CString::new(service) else {
        return Err(ERR_SEC_PARAM);
    };
    let Ok(acct) = std::ffi::CString::new(account) else {
        return Err(ERR_SEC_PARAM);
    };
    let Ok(sec) = std::ffi::CString::new(secret) else {
        return Err(ERR_SEC_PARAM);
    };
    let status = unsafe { doraemon_keychain_add_new(svc.as_ptr(), acct.as_ptr(), sec.as_ptr()) };
    if status == 0 {
        Ok(())
    } else {
        Err(status)
    }
}

pub fn keychain_get(service: &str, account: &str) -> Option<String> {
    #[cfg(target_os = "macos")]
    {
        let svc = std::ffi::CString::new(service).ok()?;
        let acct = std::ffi::CString::new(account).ok()?;
        unsafe {
            let ptr = doraemon_keychain_get(svc.as_ptr(), acct.as_ptr());
            if ptr.is_null() {
                return None;
            }
            let s = std::ffi::CStr::from_ptr(ptr).to_string_lossy().into_owned();
            doraemon_sel_free_str(ptr);
            Some(s)
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (service, account);
        None
    }
}

pub fn keychain_set(service: &str, account: &str, secret: &str) -> bool {
    #[cfg(target_os = "macos")]
    {
        let Ok(svc) = std::ffi::CString::new(service) else {
            return false;
        };
        let Ok(acct) = std::ffi::CString::new(account) else {
            return false;
        };
        let Ok(sec) = std::ffi::CString::new(secret) else {
            return false;
        };
        unsafe { doraemon_keychain_set(svc.as_ptr(), acct.as_ptr(), sec.as_ptr()) }
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (service, account, secret);
        false
    }
}

pub fn keychain_delete(service: &str, account: &str) -> bool {
    #[cfg(target_os = "macos")]
    {
        let Ok(svc) = std::ffi::CString::new(service) else {
            return false;
        };
        let Ok(acct) = std::ffi::CString::new(account) else {
            return false;
        };
        unsafe { doraemon_keychain_delete(svc.as_ptr(), acct.as_ptr()) }
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (service, account);
        false
    }
}

fn db_secret_read_row(db: &Database, db_key: &str) -> Option<String> {
    let conn = db.conn.lock().ok()?;
    conn.query_row(
        "SELECT value FROM settings WHERE key = ?1",
        params![db_key],
        |r| r.get::<_, String>(0),
    )
    .ok()
    .map(|s| s.trim().to_string())
    .filter(|s| !s.is_empty())
}

fn db_secret_delete_row(db: &Database, db_key: &str) -> Result<(), String> {
    let conn = db.conn.lock().map_err(|e| e.to_string())?;
    conn.execute("DELETE FROM settings WHERE key = ?1", params![db_key])
        .map_err(|e| e.to_string())?;
    Ok(())
}

fn db_secret_get(db: &Database, db_key: &str, service: &str, account: &str) -> Option<String> {
    #[cfg(target_os = "macos")]
    {
        if let Some(val) = keychain_get(service, account)
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
        {
            return Some(val);
        }
        // If a database migrated from Windows/Linux contains a leftover local secret row, read & promote it.
        if let Some(legacy) = db_secret_read_row(db, db_key) {
            if keychain_set(service, account, &legacy) {
                let _ = db_secret_delete_row(db, db_key);
            }
            return Some(legacy);
        }
        None
    }
    #[cfg(not(target_os = "macos"))]
    {
        // shortcut: non-macOS builds store API secrets in isolated SQLite `settings` rows excluded from `app_settings` JSON and backup exports; upgrade to `keyring` crate when adding OS vault encryption on Windows/Linux.
        let _ = (service, account);
        db_secret_read_row(db, db_key)
    }
}

fn db_secret_set(
    db: &Database,
    db_key: &str,
    service: &str,
    account: &str,
    secret: &str,
) -> Result<String, String> {
    let trimmed = secret.trim();
    if trimmed.is_empty() {
        db_secret_delete(db, db_key, service, account)?;
        return Ok(secret_storage_kind().to_string());
    }
    if trimmed.contains('\0') {
        return Err("API Key 包含无效空字符".to_string());
    }
    #[cfg(target_os = "macos")]
    {
        if !keychain_set(service, account, trimmed) {
            return Err("写入 macOS 钥匙串失败，请检查系统钥匙串访问权限".to_string());
        }
        let _ = db_secret_delete_row(db, db_key);
        Ok(secret_storage_kind().to_string())
    }
    #[cfg(not(target_os = "macos"))]
    {
        // shortcut: non-macOS builds persist secrets in isolated SQLite `settings` rows rather than an OS keyring.
        let _ = (service, account);
        let conn = db.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "INSERT OR REPLACE INTO settings (key, value) VALUES (?1, ?2)",
            params![db_key, trimmed],
        )
        .map_err(|e| e.to_string())?;
        Ok(secret_storage_kind().to_string())
    }
}

fn db_secret_delete(
    db: &Database,
    db_key: &str,
    service: &str,
    account: &str,
) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        if !keychain_delete(service, account) {
            return Err("从 macOS 钥匙串删除密钥失败，请检查系统钥匙串访问权限".to_string());
        }
        let _ = db_secret_delete_row(db, db_key);
        Ok(())
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (service, account);
        db_secret_delete_row(db, db_key)
    }
}

pub fn secret_get_with_db(
    state: &AppState,
    db_key: &str,
    service: &str,
    account: &str,
) -> Option<String> {
    db_secret_get(&state.db, db_key, service, account)
}

pub fn secret_set_with_db(
    state: &AppState,
    db_key: &str,
    service: &str,
    account: &str,
    secret: &str,
) -> Result<String, String> {
    db_secret_set(&state.db, db_key, service, account, secret)
}

pub fn secret_delete_with_db(
    state: &AppState,
    db_key: &str,
    service: &str,
    account: &str,
) -> Result<(), String> {
    db_secret_delete(&state.db, db_key, service, account)
}

fn normalize_legacy_translator_provider(raw: &str) -> Option<&'static str> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "openai" => Some("openai"),
        "deepl" => Some("deepl"),
        "libretranslate" => Some("libretranslate"),
        "ollama" => Some("ollama"),
        _ => None,
    }
}

/// Migrates any legacy plaintext `translator.api_key` stored inside `app_settings`
/// into the active provider's isolated secret slot (`translator_api_key_<provider>`),
/// clears `settings.translator.api_key` in memory, and writes back the scrubbed JSON.
pub fn migrate_legacy_translator_api_key(db: &Database, settings: &mut AppSettings) {
    let raw = settings.translator.api_key.trim().to_string();
    settings.translator.api_key.clear();
    if raw.is_empty() {
        return;
    }
    let should_persist_clear =
        if let Some(provider) = normalize_legacy_translator_provider(&settings.translator.provider)
        {
            let slot = format!("translator_api_key_{provider}");
            db_secret_get(db, &slot, KEYCHAIN_SERVICE, &slot)
                .map(|s| !s.trim().is_empty())
                .unwrap_or(false)
                || db_secret_set(db, &slot, KEYCHAIN_SERVICE, &slot, &raw).is_ok()
        } else {
            // Providers without key support (e.g. mymemory): never cross-route legacy keys.
            true
        };
    if should_persist_clear {
        let _ = db.save_settings(settings);
    }
}

fn is_executable_file(path: &std::path::Path) -> bool {
    let Ok(meta) = std::fs::metadata(path) else {
        return false;
    };
    if !meta.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        meta.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    {
        true
    }
}

fn probe_executable_in_dir(dir: &std::path::Path, name: &str) -> Option<PathBuf> {
    let direct = dir.join(name);
    if is_executable_file(&direct) {
        return Some(direct);
    }
    #[cfg(target_os = "windows")]
    {
        if std::path::Path::new(name).extension().is_none() {
            let pathext =
                std::env::var("PATHEXT").unwrap_or_else(|_| ".EXE;.CMD;.BAT;.COM".to_string());
            for ext in pathext.split(';').map(str::trim).filter(|s| !s.is_empty()) {
                let with_ext = if ext.starts_with('.') {
                    dir.join(format!("{name}{ext}"))
                } else {
                    dir.join(format!("{name}.{ext}"))
                };
                if is_executable_file(&with_ext) {
                    return Some(with_ext);
                }
            }
        }
    }
    None
}

pub fn resolve_command_path(bin: &str) -> Option<PathBuf> {
    let trimmed = bin.trim();
    if trimmed.is_empty() {
        return None;
    }
    let candidate = std::path::Path::new(trimmed);
    if candidate.is_absolute()
        || trimmed.contains(std::path::MAIN_SEPARATOR)
        || (cfg!(target_os = "windows") && trimmed.contains('/'))
    {
        if is_executable_file(candidate) {
            return Some(candidate.to_path_buf());
        }
        #[cfg(target_os = "windows")]
        if let (Some(parent), Some(name)) = (candidate.parent(), candidate.file_name()) {
            if let Some(name_str) = name.to_str() {
                return probe_executable_in_dir(parent, name_str);
            }
        }
        return None;
    }

    if let Some(path_env) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&path_env) {
            if dir.as_os_str().is_empty() {
                continue;
            }
            if let Some(found) = probe_executable_in_dir(&dir, trimmed) {
                return Some(found);
            }
        }
    }

    #[cfg(target_os = "macos")]
    {
        for dir in [
            "/opt/homebrew/bin",
            "/usr/local/bin",
            "/opt/local/bin",
            "/usr/bin",
            "/bin",
        ] {
            if let Some(found) = probe_executable_in_dir(std::path::Path::new(dir), trimmed) {
                return Some(found);
            }
        }
    }

    None
}

pub fn command_exists(bin: &str) -> bool {
    resolve_command_path(bin).is_some()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolve_command_path_handles_empty_missing_and_absolute() {
        assert!(resolve_command_path("").is_none());
        assert!(resolve_command_path("   ").is_none());
        assert!(resolve_command_path("doraemon_nonexistent_binary_xyz_999").is_none());
        assert!(!command_exists("doraemon_nonexistent_binary_xyz_999"));
        #[cfg(unix)]
        {
            assert_eq!(resolve_command_path("/bin/sh"), Some(PathBuf::from("/bin/sh")));
            assert!(command_exists("sh"));
        }
    }

    #[test]
    fn update_settings_persists_atomically_and_updates_cache() {
        let dir = std::env::temp_dir().join(format!("doraemon-db-upd-{}", uuid::Uuid::new_v4()));
        let db = Database::open(dir.clone()).expect("open db");
        let initial = db.load_settings();
        assert!(!initial.sync.device_id.trim().is_empty());

        let updated = db
            .update_settings(|s| {
                s.theme = "dark".to_string();
                s.menubar.hidden_bar_collapsed = true;
            })
            .expect("update_settings");
        assert_eq!(updated.theme, "dark");
        assert!(updated.menubar.hidden_bar_collapsed);

        let cached = db.load_settings();
        assert_eq!(cached.theme, "dark");
        assert!(cached.menubar.hidden_bar_collapsed);

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let dir_mode = std::fs::metadata(&dir).unwrap().permissions().mode() & 0o777;
            let db_mode = std::fs::metadata(dir.join("doraemon.db"))
                .unwrap()
                .permissions()
                .mode()
                & 0o777;
            assert_eq!(dir_mode, 0o700);
            assert_eq!(db_mode, 0o600);
        }

        drop(db);
        let reopened = Database::open(dir.clone()).expect("reopen db");
        let loaded = reopened.load_settings();
        assert_eq!(loaded.theme, "dark");
        assert!(loaded.menubar.hidden_bar_collapsed);
        assert_eq!(loaded.sync.device_id, initial.sync.device_id);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn corrupt_app_settings_is_backed_up_and_preserved() {
        let dir = std::env::temp_dir().join(format!("doraemon-db-corrupt-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).expect("create temp dir");
        let raw_corrupt = "{corrupt-json";
        {
            let conn = Connection::open(dir.join("doraemon.db")).expect("open seed conn");
            conn.execute_batch(
                "CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);",
            )
            .expect("create settings table");
            conn.execute(
                "INSERT INTO settings (key, value) VALUES ('app_settings', ?1)",
                params![raw_corrupt],
            )
            .expect("seed corrupt app_settings");
        }

        let db = Database::open(dir.clone()).expect("open db with corrupt settings");
        assert_eq!(db.load_settings().theme, AppSettings::default().theme);
        assert!(db.update_settings(|s| s.theme = "dark".to_string()).is_err());

        {
            let conn = db.conn.lock().expect("lock conn");
            let current: String = conn
                .query_row(
                    "SELECT value FROM settings WHERE key = 'app_settings'",
                    [],
                    |r| r.get(0),
                )
                .expect("read app_settings");
            let backup: String = conn
                .query_row(
                    "SELECT value FROM settings WHERE key = 'app_settings_corrupt_backup'",
                    [],
                    |r| r.get(0),
                )
                .expect("read app_settings_corrupt_backup");
            assert_eq!(current, raw_corrupt);
            assert_eq!(backup, raw_corrupt);
        }

        let _ = std::fs::remove_dir_all(&dir);
    }
}
