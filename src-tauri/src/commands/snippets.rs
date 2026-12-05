use crate::db::AppState;
use crate::models::{SnippetInput, SnippetItem};
use tauri::State;

#[tauri::command]
pub fn list_snippets(
    _state: State<'_, AppState>,
    _query: Option<String>,
    _category: Option<String>,
) -> Result<Vec<SnippetItem>, String> {
    Ok(vec![])
}

#[tauri::command]
pub fn upsert_snippet(_state: State<'_, AppState>, _input: SnippetInput) -> Result<SnippetItem, String> {
    Err("not implemented".into())
}

#[tauri::command]
pub fn delete_snippet(_state: State<'_, AppState>, _id: String) -> Result<(), String> {
    Err("not implemented".into())
}

#[tauri::command]
pub fn render_and_copy_snippet(_state: State<'_, AppState>, _id: String) -> Result<String, String> {
    Err("not implemented".into())
}
