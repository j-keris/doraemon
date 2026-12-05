use crate::db::AppState;
use crate::models::{AppSettings, CaptureSnapshot, PlatformInfo};
use tauri::{AppHandle, State};

pub fn show_main_window_internal(_app: &AppHandle, _tool_id: Option<String>) -> Result<(), String> {
    Err("not implemented".into())
}

pub fn toggle_palette_window_internal(_app: &AppHandle) -> Result<(), String> {
    Err("not implemented".into())
}

pub fn apply_window_preset_internal(_preset: &str) -> Result<String, String> {
    Err("not implemented".into())
}

#[tauri::command]
pub fn get_settings(state: State<'_, AppState>) -> AppSettings {
    state.db.load_settings()
}

#[tauri::command]
pub fn save_settings(
    _app: AppHandle,
    state: State<'_, AppState>,
    settings: AppSettings,
) -> Result<AppSettings, String> {
    state.db.save_settings(&settings)?;
    Ok(settings)
}

#[tauri::command]
pub fn get_platform_info(_state: State<'_, AppState>) -> PlatformInfo {
    unimplemented!()
}

#[tauri::command]
pub fn open_permission_settings(_kind: String) -> Result<(), String> {
    Err("not implemented".into())
}

#[tauri::command]
pub fn apply_window_preset(preset: String) -> Result<String, String> {
    apply_window_preset_internal(&preset)
}

#[tauri::command]
pub fn show_main_window(app: AppHandle, tool_id: Option<String>) -> Result<(), String> {
    show_main_window_internal(&app, tool_id)
}

#[tauri::command]
pub fn toggle_palette_window(app: AppHandle) -> Result<(), String> {
    toggle_palette_window_internal(&app)
}

#[tauri::command]
pub async fn open_capture_window(
    _app: AppHandle,
    _state: State<'_, AppState>,
    _mode: String,
) -> Result<CaptureSnapshot, String> {
    Err("not implemented".into())
}

#[tauri::command]
pub fn get_last_capture(state: State<'_, AppState>) -> Option<CaptureSnapshot> {
    state.last_capture.lock().ok().and_then(|g| g.clone())
}

#[tauri::command]
pub fn close_window_by_label(_app: AppHandle, _label: String) -> Result<(), String> {
    Err("not implemented".into())
}

#[tauri::command]
pub fn export_app_data(_state: State<'_, AppState>) -> Result<String, String> {
    Err("not implemented".into())
}

#[tauri::command]
pub fn import_app_data(_app: AppHandle, _state: State<'_, AppState>, _json: String) -> Result<(), String> {
    Err("not implemented".into())
}
