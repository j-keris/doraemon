use crate::db::AppState;
use crate::models::ClipboardItem;
use tauri::{AppHandle, State};

pub fn spawn_clipboard_watcher(_app: AppHandle) {}

#[tauri::command]
pub fn list_clipboard(
    _state: State<'_, AppState>,
    _query: Option<String>,
    _kind: Option<String>,
    _limit: Option<u32>,
    _pinned_only: Option<bool>,
) -> Result<Vec<ClipboardItem>, String> {
    Ok(vec![])
}

#[tauri::command]
pub fn toggle_clipboard_pin(_state: State<'_, AppState>, _id: String) -> Result<ClipboardItem, String> {
    Err("not implemented".into())
}

#[tauri::command]
pub fn delete_clipboard_item(_state: State<'_, AppState>, _id: String) -> Result<(), String> {
    Err("not implemented".into())
}

#[tauri::command]
pub fn clear_clipboard_history(_state: State<'_, AppState>, _keep_pinned: bool) -> Result<u64, String> {
    Ok(0)
}

#[tauri::command]
pub fn copy_text_to_clipboard(_state: State<'_, AppState>, _text: String) -> Result<(), String> {
    Err("not implemented".into())
}

#[tauri::command]
pub fn copy_image_base64_to_clipboard(_state: State<'_, AppState>, _data_url: String) -> Result<(), String> {
    Err("not implemented".into())
}

#[tauri::command]
pub fn copy_clipboard_item(
    _state: State<'_, AppState>,
    _id: String,
    _plain_text: Option<bool>,
) -> Result<(), String> {
    Err("not implemented".into())
}

#[tauri::command]
pub fn get_clipboard_image_data_url(_state: State<'_, AppState>, _id: String) -> Result<String, String> {
    Err("not implemented".into())
}

#[tauri::command]
pub fn get_current_clipboard_image() -> Result<Option<String>, String> {
    Ok(None)
}
