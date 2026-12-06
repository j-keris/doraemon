use crate::db::AppState;
use crate::models::{
    VpnConnection, VpnDiagnostics, VpnEditPayload, VpnHelperStatus, VpnInput,
};
use tauri::{AppHandle, Manager, State, WebviewWindow};

fn ensure_main_window(window: &WebviewWindow) -> Result<(), String> {
    if window.label() != "main" {
        return Err("VPN 操作仅限应用主页面".to_string());
    }
    Ok(())
}

pub fn init_vpn_auto_connect(app: AppHandle) {
    let should_auto_connect = app
        .state::<AppState>()
        .db
        .load_settings()
        .auto_connect_vpn;
    if !should_auto_connect {
        return;
    }
    tauri::async_runtime::spawn(async move {
        let state = app.state::<AppState>();
        let errors = state
            .vpn_runtime
            .start_all_vpns(&app, &state.db, true, true)
            .await;
        if !errors.is_empty() {
            eprintln!("[doraemon][vpn] auto-connect errors: {}", errors.join("; "));
        }
    });
}

#[tauri::command]
pub fn vpn_list(
    window: WebviewWindow,
    state: State<'_, AppState>,
    include_logs: Option<bool>,
) -> Result<Vec<VpnConnection>, String> {
    ensure_main_window(&window)?;
    Ok(state
        .vpn_runtime
        .list_vpns(&state.db, include_logs.unwrap_or(false)))
}

#[tauri::command]
pub fn vpn_logs(
    window: WebviewWindow,
    state: State<'_, AppState>,
    id: String,
) -> Result<Vec<String>, String> {
    ensure_main_window(&window)?;
    Ok(state.vpn_runtime.get_logs(&id))
}

#[tauri::command]
pub fn vpn_logs_subscribe(
    window: WebviewWindow,
    state: State<'_, AppState>,
    id: Option<String>,
) -> Result<Vec<String>, String> {
    ensure_main_window(&window)?;
    Ok(state.vpn_runtime.subscribe_logs(id.as_deref()))
}

#[tauri::command]
pub fn vpn_logs_unsubscribe(
    window: WebviewWindow,
    state: State<'_, AppState>,
    id: Option<String>,
) -> Result<bool, String> {
    ensure_main_window(&window)?;
    Ok(state.vpn_runtime.unsubscribe_logs(id.as_deref()))
}

#[tauri::command]
pub fn vpn_save(
    window: WebviewWindow,
    app: AppHandle,
    state: State<'_, AppState>,
    input: VpnInput,
) -> Result<VpnConnection, String> {
    ensure_main_window(&window)?;
    state.vpn_runtime.save_vpn(&app, &state.db, input)
}

#[tauri::command]
pub fn vpn_set_auto_connect(
    window: WebviewWindow,
    app: AppHandle,
    state: State<'_, AppState>,
    id: String,
    auto_connect: bool,
) -> Result<VpnConnection, String> {
    ensure_main_window(&window)?;
    state
        .vpn_runtime
        .set_auto_connect(&app, &state.db, &id, auto_connect)
}

#[tauri::command]
pub fn vpn_edit(
    window: WebviewWindow,
    state: State<'_, AppState>,
    id: String,
) -> Result<Option<VpnEditPayload>, String> {
    ensure_main_window(&window)?;
    state.vpn_runtime.get_edit_payload(&state.db, &id)
}

#[tauri::command]
pub async fn vpn_delete(
    window: WebviewWindow,
    app: AppHandle,
    state: State<'_, AppState>,
    id: String,
) -> Result<(), String> {
    ensure_main_window(&window)?;
    state.vpn_runtime.delete_vpn(&app, &state.db, &id).await
}

#[tauri::command]
pub async fn vpn_action(
    window: WebviewWindow,
    app: AppHandle,
    state: State<'_, AppState>,
    action: String,
    id: Option<String>,
) -> Result<Vec<String>, String> {
    ensure_main_window(&window)?;
    match action.as_str() {
        "connectAll" => Ok(state
            .vpn_runtime
            .start_all_vpns(&app, &state.db, false, false)
            .await),
        "connectAllSilent" => Ok(state
            .vpn_runtime
            .start_all_vpns(&app, &state.db, true, true)
            .await),
        "disconnectAll" => {
            state.vpn_runtime.stop_all_vpns(&app, &state.db).await;
            Ok(Vec::new())
        }
        "connect" => {
            let target = id.ok_or_else(|| "缺少 VPN ID".to_string())?;
            state.vpn_runtime.start_vpn(&app, &state.db, &target).await?;
            Ok(Vec::new())
        }
        "disconnect" => {
            let target = id.ok_or_else(|| "缺少 VPN ID".to_string())?;
            state
                .vpn_runtime
                .stop_vpn(&app, &state.db, &target, false)
                .await;
            Ok(Vec::new())
        }
        "reconnect" => {
            let target = id.ok_or_else(|| "缺少 VPN ID".to_string())?;
            state
                .vpn_runtime
                .stop_vpn(&app, &state.db, &target, false)
                .await;
            state.vpn_runtime.start_vpn(&app, &state.db, &target).await?;
            Ok(Vec::new())
        }
        _ => Err("未知 VPN 操作".to_string()),
    }
}

#[tauri::command]
pub async fn vpn_diagnostics(
    window: WebviewWindow,
    state: State<'_, AppState>,
) -> Result<VpnDiagnostics, String> {
    ensure_main_window(&window)?;
    Ok(state.vpn_runtime.diagnostics().await)
}

#[tauri::command]
pub async fn vpn_helper(
    window: WebviewWindow,
    app: AppHandle,
    state: State<'_, AppState>,
    action: String,
) -> Result<VpnHelperStatus, String> {
    ensure_main_window(&window)?;
    state
        .vpn_runtime
        .handle_helper(&app, &state.db, &action)
        .await
}
