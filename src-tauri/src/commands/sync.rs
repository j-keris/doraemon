use crate::db::AppState;
use crate::models::{
    RemoteFolderOffer, SyncConflictDiffPayload, SyncConflictItem, SyncFolder, SyncFolderInput,
    SyncLogItem, SyncOverviewStatus, SyncPairingCode, SyncPeer, SyncPeerPingResult,
    SyncPlanPreview, SyncRunResult, SyncTrashItem, TailscaleStatus,
};
use rusqlite::params;
use std::sync::atomic::Ordering;
use std::sync::Arc;
use tauri::{AppHandle, Emitter, Manager, State, WebviewWindow};

pub fn init_sync_background(app: AppHandle) {
    crate::sync::spawn_scheduler(app.clone());
    tauri::async_runtime::spawn(async move {
        let state = app.state::<AppState>();
        let db = Arc::clone(&state.db);
        let rt = Arc::clone(&state.sync_runtime);
        let db_cfg = Arc::clone(&db);
        let enabled = tokio::task::spawn_blocking(move || db_cfg.load_settings().sync.enabled)
            .await
            .unwrap_or(false);
        if enabled {
            let _ = crate::sync::start_or_reconfigure_server(db, rt, Some(app.clone())).await;
            let app_w = app.clone();
            let _ = tokio::task::spawn_blocking(move || {
                crate::sync::rebuild_watchers(&app_w);
            })
            .await;
        }
        let app_b = app.clone();
        let _ = tokio::task::spawn_blocking(move || {
            crate::sync::refresh_sync_tray_badge(&app_b);
        })
        .await;
    });
}

pub fn reconfigure_sync_service_background(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        let state = app.state::<AppState>();
        let db = Arc::clone(&state.db);
        let rt = Arc::clone(&state.sync_runtime);
        let _ = crate::sync::start_or_reconfigure_server(db, rt, Some(app.clone())).await;
        let app_bg = app.clone();
        let _ = tokio::task::spawn_blocking(move || {
            crate::sync::rebuild_watchers(&app_bg);
            crate::sync::refresh_sync_tray_badge(&app_bg);
        })
        .await;
    });
}

pub fn trigger_sync_all_background(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        let state = app.state::<AppState>();
        let db = Arc::clone(&state.db);
        let rt = Arc::clone(&state.sync_runtime);
        let db_load = Arc::clone(&db);
        let folders = tokio::task::spawn_blocking(move || {
            crate::sync::load_all_folder_rows(&db_load).unwrap_or_default()
        })
        .await
        .unwrap_or_default();
        for f in folders {
            if f.paused {
                continue;
            }
            let _ = crate::sync::execute_folder_sync(
                Arc::clone(&db),
                Arc::clone(&rt),
                Some(app.clone()),
                &f.id,
                false,
                None,
            )
            .await;
        }
    });
}

#[tauri::command]
pub async fn get_tailscale_status(state: State<'_, AppState>) -> Result<TailscaleStatus, String> {
    let db = Arc::clone(&state.db);
    let rt = Arc::clone(&state.sync_runtime);
    tokio::task::spawn_blocking(move || crate::sync::get_tailscale_status_full(&db, &rt))
        .await
        .map_err(|e| format!("查询 Tailscale 状态失败: {e}"))
}

#[tauri::command]
pub async fn get_sync_overview(app: AppHandle) -> SyncOverviewStatus {
    let app_for_task = app.clone();
    tokio::task::spawn_blocking(move || {
        let state = app_for_task.state::<AppState>();
        crate::sync::build_overview_status(&state)
    })
    .await
    .unwrap_or_else(|_| {
        let state = app.state::<AppState>();
        crate::sync::build_overview_status(&state)
    })
}

#[tauri::command]
pub async fn restart_sync_server(
    window: WebviewWindow,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<Option<String>, String> {
    crate::commands::system::ensure_main_window(&window)?;
    let res = crate::sync::start_or_reconfigure_server(
        Arc::clone(&state.db),
        Arc::clone(&state.sync_runtime),
        Some(app.clone()),
    )
    .await;
    let app_bg = app.clone();
    let _ = tokio::task::spawn_blocking(move || {
        crate::sync::rebuild_watchers(&app_bg);
        crate::sync::refresh_sync_tray_badge(&app_bg);
    })
    .await;
    res
}

#[tauri::command]
pub async fn start_sync_pairing(
    window: WebviewWindow,
    state: State<'_, AppState>,
) -> Result<SyncPairingCode, String> {
    crate::commands::system::ensure_main_window(&window)?;
    let db = Arc::clone(&state.db);
    let rt = Arc::clone(&state.sync_runtime);
    tokio::task::spawn_blocking(move || crate::sync::create_pairing_code(&db, &rt))
        .await
        .map_err(|e| format!("生成配对码失败: {e}"))?
}

#[tauri::command]
pub async fn pair_with_peer(
    window: WebviewWindow,
    app: AppHandle,
    state: State<'_, AppState>,
    address: String,
    port: u16,
    code: String,
    tailscale_node_id: Option<String>,
) -> Result<SyncPeer, String> {
    crate::commands::system::ensure_main_window(&window)?;
    let peer = crate::sync::pair_with_peer(
        &state.db,
        &state.sync_runtime,
        address,
        port,
        code,
        tailscale_node_id,
    )
    .await?;
    let _ = app.emit(
        "doraemon://sync-peers-changed",
        chrono::Utc::now().timestamp_millis(),
    );
    let app_bg = app.clone();
    let _ = tokio::task::spawn_blocking(move || {
        crate::sync::refresh_sync_tray_badge(&app_bg);
    })
    .await;
    Ok(peer)
}

#[tauri::command]
pub async fn list_sync_peers(state: State<'_, AppState>) -> Result<Vec<SyncPeer>, String> {
    let db = Arc::clone(&state.db);
    tokio::task::spawn_blocking(move || crate::sync::list_peers(&db))
        .await
        .map_err(|e| format!("查询配对设备列表失败: {e}"))?
}

#[tauri::command]
pub async fn remove_sync_peer(
    window: WebviewWindow,
    app: AppHandle,
    state: State<'_, AppState>,
    peer_id: String,
) -> Result<(), String> {
    crate::commands::system::ensure_main_window(&window)?;
    let db = Arc::clone(&state.db);
    let rt = Arc::clone(&state.sync_runtime);
    tokio::task::spawn_blocking(move || -> Result<(), String> {
        let folder_ids: Vec<String> = {
            let conn = db.read_conn()?;
            let mut stmt = conn
                .prepare("SELECT id FROM sync_folders WHERE peer_id = ?1")
                .map_err(|e| format!("查询设备关联同步目录失败: {e}"))?;
            let rows = stmt
                .query_map(params![&peer_id], |r| r.get::<_, String>(0))
                .map_err(|e| format!("读取设备关联同步目录失败: {e}"))?;
            rows.filter_map(Result::ok).collect()
        };
        if !folder_ids.is_empty() {
            if let Ok(map) = rt.active_syncs.lock() {
                for fid in &folder_ids {
                    if let Some(flag) = map.get(fid) {
                        flag.store(true, Ordering::SeqCst);
                    }
                }
            }
            for fid in &folder_ids {
                rt.clear_case_conflicts_for_folder(fid);
                rt.invalidate_ignore_cache(fid);
            }
        }
        {
            let conn = db.conn.lock().map_err(|e| e.to_string())?;
            conn.execute("DELETE FROM sync_peers WHERE id = ?1", params![peer_id])
                .map_err(|e| format!("移除配对设备失败: {e}"))?;
        }
        rt.invalidate_peer_auth_cache();
        crate::sync::rebuild_watchers(&app);
        crate::sync::refresh_sync_tray_badge(&app);
        Ok(())
    })
    .await
    .map_err(|e| format!("移除配对设备失败: {e}"))?
}

#[tauri::command]
pub async fn ping_sync_peer(
    state: State<'_, AppState>,
    peer_id: String,
) -> Result<SyncPeerPingResult, String> {
    crate::sync::ping_peer(&state.db, &peer_id).await
}

#[tauri::command]
pub async fn list_remote_folders(
    state: State<'_, AppState>,
    peer_id: String,
) -> Result<Vec<RemoteFolderOffer>, String> {
    crate::sync::list_remote_folders(&state.db, &peer_id).await
}

#[tauri::command]
pub async fn list_sync_folders(state: State<'_, AppState>) -> Result<Vec<SyncFolder>, String> {
    let db = Arc::clone(&state.db);
    tokio::task::spawn_blocking(move || crate::sync::list_folders(&db))
        .await
        .map_err(|e| format!("查询同步目录列表失败: {e}"))?
}

#[tauri::command]
pub async fn upsert_sync_folder(
    window: WebviewWindow,
    app: AppHandle,
    state: State<'_, AppState>,
    input: SyncFolderInput,
) -> Result<SyncFolder, String> {
    crate::commands::system::ensure_main_window(&window)?;
    let db = Arc::clone(&state.db);
    let rt = Arc::clone(&state.sync_runtime);
    tokio::task::spawn_blocking(move || -> Result<SyncFolder, String> {
        let folder = crate::sync::upsert_folder(&db, input)?;
        rt.invalidate_ignore_cache(&folder.id);
        crate::sync::rebuild_watchers(&app);
        crate::sync::refresh_sync_tray_badge(&app);
        Ok(folder)
    })
    .await
    .map_err(|e| format!("保存同步目录失败: {e}"))?
}

#[tauri::command]
pub async fn delete_sync_folder(
    window: WebviewWindow,
    app: AppHandle,
    state: State<'_, AppState>,
    folder_id: String,
) -> Result<(), String> {
    crate::commands::system::ensure_main_window(&window)?;
    let db = Arc::clone(&state.db);
    let rt = Arc::clone(&state.sync_runtime);
    tokio::task::spawn_blocking(move || -> Result<(), String> {
        if let Ok(map) = rt.active_syncs.lock() {
            if let Some(flag) = map.get(&folder_id) {
                flag.store(true, Ordering::SeqCst);
            }
        }
        {
            let conn = db.conn.lock().map_err(|e| e.to_string())?;
            conn.execute("DELETE FROM sync_folders WHERE id = ?1", params![&folder_id])
                .map_err(|e| format!("删除同步目录配置失败: {e}"))?;
        }
        rt.clear_case_conflicts_for_folder(&folder_id);
        rt.invalidate_ignore_cache(&folder_id);
        crate::sync::rebuild_watchers(&app);
        crate::sync::refresh_sync_tray_badge(&app);
        Ok(())
    })
    .await
    .map_err(|e| format!("删除同步目录配置失败: {e}"))?
}

#[tauri::command]
pub async fn set_sync_folder_paused(
    app: AppHandle,
    state: State<'_, AppState>,
    folder_id: String,
    paused: bool,
) -> Result<(), String> {
    let db = Arc::clone(&state.db);
    tokio::task::spawn_blocking(move || -> Result<(), String> {
        {
            let conn = db.conn.lock().map_err(|e| e.to_string())?;
            conn.execute(
                "UPDATE sync_folders SET paused = ?1 WHERE id = ?2",
                params![if paused { 1 } else { 0 }, folder_id],
            )
            .map_err(|e| format!("更新暂停状态失败: {e}"))?;
        }
        crate::sync::rebuild_watchers(&app);
        crate::sync::refresh_sync_tray_badge(&app);
        Ok(())
    })
    .await
    .map_err(|e| format!("更新暂停状态失败: {e}"))?
}

#[tauri::command]
pub async fn preview_sync_folder(
    state: State<'_, AppState>,
    folder_id: String,
) -> Result<SyncPlanPreview, String> {
    crate::sync::preview_folder_sync(Arc::clone(&state.db), &folder_id).await
}

#[tauri::command]
pub async fn run_sync_folder(
    app: AppHandle,
    state: State<'_, AppState>,
    folder_id: String,
    allow_mass_delete: Option<bool>,
    conflict_override: Option<String>,
) -> Result<SyncRunResult, String> {
    crate::sync::execute_folder_sync(
        Arc::clone(&state.db),
        Arc::clone(&state.sync_runtime),
        Some(app),
        &folder_id,
        allow_mass_delete.unwrap_or(false),
        conflict_override,
    )
    .await
}

#[tauri::command]
pub async fn run_sync_all(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<Vec<SyncRunResult>, String> {
    let db_load = Arc::clone(&state.db);
    let folders = tokio::task::spawn_blocking(move || crate::sync::load_all_folder_rows(&db_load))
        .await
        .map_err(|e| format!("读取同步目录失败: {e}"))??;
    let mut results = Vec::new();
    for f in folders {
        if f.paused {
            continue;
        }
        match crate::sync::execute_folder_sync(
            Arc::clone(&state.db),
            Arc::clone(&state.sync_runtime),
            Some(app.clone()),
            &f.id,
            false,
            None,
        )
        .await
        {
            Ok(r) => results.push(r),
            Err(e) => results.push(SyncRunResult {
                folder_id: f.id,
                status: "error".to_string(),
                uploaded: 0,
                downloaded: 0,
                deleted_remote: 0,
                deleted_local: 0,
                moved: 0,
                conflicts: 0,
                transferred_bytes: 0,
                duration_ms: 0,
                message: e,
                plan: None,
            }),
        }
    }
    Ok(results)
}

#[tauri::command]
pub fn cancel_sync_folder(state: State<'_, AppState>, folder_id: String) -> bool {
    if let Ok(map) = state.sync_runtime.active_syncs.lock() {
        if let Some(flag) = map.get(&folder_id) {
            flag.store(true, Ordering::SeqCst);
            return true;
        }
    }
    false
}

#[tauri::command]
pub async fn list_sync_conflicts(
    state: State<'_, AppState>,
    folder_id: Option<String>,
) -> Result<Vec<SyncConflictItem>, String> {
    let db = Arc::clone(&state.db);
    tokio::task::spawn_blocking(move || crate::sync::list_conflicts(&db, folder_id.as_deref()))
        .await
        .map_err(|e| format!("读取冲突列表失败: {e}"))?
}

#[tauri::command]
pub async fn get_sync_conflict_diff(
    state: State<'_, AppState>,
    conflict_id: String,
) -> Result<SyncConflictDiffPayload, String> {
    let db = Arc::clone(&state.db);
    tokio::task::spawn_blocking(move || crate::sync::get_conflict_diff(&db, &conflict_id))
        .await
        .map_err(|e| format!("读取冲突差异失败: {e}"))?
}

#[tauri::command]
pub async fn resolve_sync_conflict(
    window: WebviewWindow,
    app: AppHandle,
    state: State<'_, AppState>,
    conflict_id: String,
    choice: String,
) -> Result<String, String> {
    crate::commands::system::ensure_main_window(&window)?;
    let db = Arc::clone(&state.db);
    let rt = Arc::clone(&state.sync_runtime);
    tokio::task::spawn_blocking(move || -> Result<String, String> {
        let fid = crate::sync::resolve_conflict_with_runtime(&db, Some(&rt), &conflict_id, &choice)?;
        crate::sync::refresh_sync_tray_badge(&app);
        Ok(fid)
    })
    .await
    .map_err(|e| format!("处理冲突失败: {e}"))?
}

#[tauri::command]
pub async fn list_sync_trash(
    state: State<'_, AppState>,
    folder_id: Option<String>,
    limit: Option<u32>,
) -> Result<Vec<SyncTrashItem>, String> {
    let db = Arc::clone(&state.db);
    let lim = limit.unwrap_or(100);
    tokio::task::spawn_blocking(move || crate::sync::list_trash(&db, folder_id.as_deref(), lim))
        .await
        .map_err(|e| format!("读取回收站失败: {e}"))?
}

#[tauri::command]
pub async fn restore_sync_trash_item(
    window: WebviewWindow,
    state: State<'_, AppState>,
    trash_id: String,
) -> Result<String, String> {
    crate::commands::system::ensure_main_window(&window)?;
    let db = Arc::clone(&state.db);
    tokio::task::spawn_blocking(move || crate::sync::trash::restore_trash_item(&db, &trash_id))
        .await
        .map_err(|e| format!("恢复回收站文件失败: {e}"))?
}

#[tauri::command]
pub async fn purge_sync_trash(
    window: WebviewWindow,
    state: State<'_, AppState>,
    folder_id: Option<String>,
) -> Result<u32, String> {
    crate::commands::system::ensure_main_window(&window)?;
    let db = Arc::clone(&state.db);
    tokio::task::spawn_blocking(move || crate::sync::trash::purge_trash(&db, folder_id.as_deref()))
        .await
        .map_err(|e| format!("清空回收站失败: {e}"))?
}

#[tauri::command]
pub async fn list_sync_logs(
    state: State<'_, AppState>,
    folder_id: Option<String>,
    limit: Option<u32>,
) -> Result<Vec<SyncLogItem>, String> {
    let db = Arc::clone(&state.db);
    let lim = limit.unwrap_or(150);
    tokio::task::spawn_blocking(move || crate::sync::list_logs(&db, folder_id.as_deref(), lim))
        .await
        .map_err(|e| format!("读取同步日志失败: {e}"))?
}
