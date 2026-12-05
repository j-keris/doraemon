use crate::db::AppState;
use crate::models::{CaptureSnapshot, ColorHistoryItem, PinItem, ScreenRegion};
use tauri::{AppHandle, State};

#[tauri::command]
pub async fn capture_screen(
    _state: State<'_, AppState>,
    _mode: String,
    _region: Option<ScreenRegion>,
) -> Result<CaptureSnapshot, String> {
    Err("not implemented".into())
}

#[tauri::command]
pub fn save_data_url_image(_data_url: String, _path: String) -> Result<String, String> {
    Err("not implemented".into())
}

#[tauri::command]
pub fn save_temp_image(_state: State<'_, AppState>, _data_url: String) -> Result<String, String> {
    Err("not implemented".into())
}

#[tauri::command]
pub fn create_pin_window(
    _app: AppHandle,
    _state: State<'_, AppState>,
    _image_data_url: String,
    _title: Option<String>,
    _width: Option<u32>,
    _height: Option<u32>,
) -> Result<PinItem, String> {
    Err("not implemented".into())
}

#[tauri::command]
pub fn list_pins(_state: State<'_, AppState>) -> Result<Vec<PinItem>, String> {
    Ok(vec![])
}

#[tauri::command]
pub fn get_pin_item(_state: State<'_, AppState>, _id: String) -> Option<PinItem> {
    None
}

#[tauri::command]
pub fn close_pin_window(_app: AppHandle, _state: State<'_, AppState>, _id: String) -> Result<(), String> {
    Err("not implemented".into())
}

#[tauri::command]
pub fn set_pin_click_through(
    _app: AppHandle,
    _state: State<'_, AppState>,
    _id: String,
    _enabled: bool,
) -> Result<(), String> {
    Err("not implemented".into())
}

#[tauri::command]
pub fn list_color_history(_state: State<'_, AppState>) -> Result<Vec<ColorHistoryItem>, String> {
    Ok(vec![])
}

#[tauri::command]
pub fn add_color_history(
    _state: State<'_, AppState>,
    _hex: String,
    _label: Option<String>,
) -> Result<ColorHistoryItem, String> {
    Err("not implemented".into())
}

#[tauri::command]
pub fn delete_color_history(_state: State<'_, AppState>, _id: String) -> Result<(), String> {
    Err("not implemented".into())
}

#[tauri::command]
pub fn clear_color_history(_state: State<'_, AppState>) -> Result<(), String> {
    Err("not implemented".into())
}
