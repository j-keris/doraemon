use crate::db::AppState;
use crate::models::{
    HostsPayload, HostsProfile, HostsProfileInput, KeepAwakeStatus, NetworkInfo, PomodoroStats,
    PortInfo, StickyNote, StickyNoteInput, TranslateRequest, TranslateResult,
    TranslationHistoryItem,
};
use tauri::{AppHandle, State};

pub fn set_keep_awake_internal(
    _app: &AppHandle,
    _state: &AppState,
    _enabled: bool,
    _duration_minutes: Option<u64>,
    _prevent_display: Option<bool>,
) -> Result<KeepAwakeStatus, String> {
    Err("not implemented".into())
}

#[tauri::command]
pub fn list_sticky_notes(
    _state: State<'_, AppState>,
    _query: Option<String>,
) -> Result<Vec<StickyNote>, String> {
    Ok(vec![])
}

#[tauri::command]
pub fn get_sticky_note(_state: State<'_, AppState>, _id: String) -> Option<StickyNote> {
    None
}

#[tauri::command]
pub fn upsert_sticky_note(
    _state: State<'_, AppState>,
    _input: StickyNoteInput,
) -> Result<StickyNote, String> {
    Err("not implemented".into())
}

#[tauri::command]
pub fn delete_sticky_note(
    _app: AppHandle,
    _state: State<'_, AppState>,
    _id: String,
) -> Result<(), String> {
    Err("not implemented".into())
}

#[tauri::command]
pub fn open_sticky_note_window(
    _app: AppHandle,
    _state: State<'_, AppState>,
    _id: String,
) -> Result<(), String> {
    Err("not implemented".into())
}

#[tauri::command]
pub async fn translate_text(
    _state: State<'_, AppState>,
    _req: TranslateRequest,
) -> Result<TranslateResult, String> {
    Err("not implemented".into())
}

#[tauri::command]
pub fn list_translation_history(
    _state: State<'_, AppState>,
    _limit: Option<u32>,
) -> Result<Vec<TranslationHistoryItem>, String> {
    Ok(vec![])
}

#[tauri::command]
pub fn clear_translation_history(_state: State<'_, AppState>) -> Result<(), String> {
    Err("not implemented".into())
}

#[tauri::command]
pub fn get_keep_awake_status(_state: State<'_, AppState>) -> KeepAwakeStatus {
    unimplemented!()
}

#[tauri::command]
pub fn set_keep_awake(
    app: AppHandle,
    state: State<'_, AppState>,
    enabled: bool,
    duration_minutes: Option<u64>,
    prevent_display: Option<bool>,
) -> Result<KeepAwakeStatus, String> {
    set_keep_awake_internal(&app, &state, enabled, duration_minutes, prevent_display)
}

#[tauri::command]
pub fn get_pomodoro_stats(_state: State<'_, AppState>) -> Result<PomodoroStats, String> {
    Err("not implemented".into())
}

#[tauri::command]
pub fn record_pomodoro_session(
    _state: State<'_, AppState>,
    _kind: String,
    _duration_minutes: u32,
) -> Result<PomodoroStats, String> {
    Err("not implemented".into())
}

#[tauri::command]
pub fn update_tray_status(app: AppHandle, title: Option<String>) {
    crate::tray::set_tray_title(&app, title.as_deref());
}

#[tauri::command]
pub async fn list_listening_ports() -> Result<Vec<PortInfo>, String> {
    Err("not implemented".into())
}

#[tauri::command]
pub fn kill_process_by_pid(_pid: u32, _force: Option<bool>) -> Result<(), String> {
    Err("not implemented".into())
}

#[tauri::command]
pub fn read_system_hosts(_state: State<'_, AppState>) -> Result<HostsPayload, String> {
    Err("not implemented".into())
}

#[tauri::command]
pub fn save_hosts_profile(
    _state: State<'_, AppState>,
    _input: HostsProfileInput,
) -> Result<HostsProfile, String> {
    Err("not implemented".into())
}

#[tauri::command]
pub fn delete_hosts_profile(_state: State<'_, AppState>, _id: String) -> Result<(), String> {
    Err("not implemented".into())
}

#[tauri::command]
pub fn apply_system_hosts(_content: String) -> Result<String, String> {
    Err("not implemented".into())
}

#[tauri::command]
pub async fn get_network_info(_fetch_public_ip: Option<bool>) -> Result<NetworkInfo, String> {
    Err("not implemented".into())
}
