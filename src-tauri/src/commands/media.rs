use crate::db::AppState;
use crate::models::{
    IconGenRequest, IconGenResult, ImageConvertRequest, ImageConvertResult, RecorderStatus,
    RecordingResult, StartRecordingRequest,
};
use tauri::State;

#[tauri::command]
pub async fn convert_images(_req: ImageConvertRequest) -> Result<Vec<ImageConvertResult>, String> {
    Err("not implemented".into())
}

#[tauri::command]
pub fn generate_qr_svg(
    _text: String,
    _fg: String,
    _bg: String,
    _ec_level: String,
) -> Result<String, String> {
    Err("not implemented".into())
}

#[tauri::command]
pub fn decode_qr_image(
    _image_data_url: Option<String>,
    _image_path: Option<String>,
) -> Result<Vec<String>, String> {
    Err("not implemented".into())
}

#[tauri::command]
pub async fn generate_app_icons(_req: IconGenRequest) -> Result<IconGenResult, String> {
    Err("not implemented".into())
}

#[tauri::command]
pub fn get_recorder_status(_state: State<'_, AppState>) -> RecorderStatus {
    unimplemented!()
}

#[tauri::command]
pub fn start_screen_recording(
    _state: State<'_, AppState>,
    _req: StartRecordingRequest,
) -> Result<RecorderStatus, String> {
    Err("not implemented".into())
}

#[tauri::command]
pub async fn stop_screen_recording(_state: State<'_, AppState>) -> Result<RecordingResult, String> {
    Err("not implemented".into())
}
