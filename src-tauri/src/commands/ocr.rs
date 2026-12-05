use crate::db::AppState;
use crate::models::OcrResult;
use tauri::State;

#[tauri::command]
pub async fn run_ocr(
    _state: State<'_, AppState>,
    _image_data_url: Option<String>,
    _image_path: Option<String>,
    _languages: Option<Vec<String>>,
) -> Result<OcrResult, String> {
    Err("not implemented".into())
}
