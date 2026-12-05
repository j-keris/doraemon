use crate::db::AppState;
use crate::models::{BatchRenameResult, FileEntryInfo, FileHashResult, RenamePair};
use tauri::State;

#[tauri::command]
pub fn list_folder_files(_folder: String, _recursive: bool) -> Result<Vec<FileEntryInfo>, String> {
    Err("not implemented".into())
}

#[tauri::command]
pub fn execute_batch_rename(
    _state: State<'_, AppState>,
    _items: Vec<RenamePair>,
) -> Result<BatchRenameResult, String> {
    Err("not implemented".into())
}

#[tauri::command]
pub fn undo_last_batch_rename(_state: State<'_, AppState>) -> Result<BatchRenameResult, String> {
    Err("not implemented".into())
}

#[tauri::command]
pub fn has_undo_batch_rename(_state: State<'_, AppState>) -> bool {
    false
}

#[tauri::command]
pub async fn compute_file_hashes(_paths: Vec<String>) -> Result<Vec<FileHashResult>, String> {
    Err("not implemented".into())
}

#[tauri::command]
pub fn compute_text_hashes(_text: String) -> Result<FileHashResult, String> {
    Err("not implemented".into())
}
