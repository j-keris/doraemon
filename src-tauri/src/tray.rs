use crate::commands;
use crate::db::AppState;
use tauri::{
    image::Image,
    menu::{Menu, MenuItem, PredefinedMenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Emitter, Manager,
};

pub const TRAY_ID: &str = "doraemon-tray";

pub fn setup_tray(app: &AppHandle) -> Result<(), String> {
    let show = MenuItem::with_id(app, "show", "打开 Doraemon 主窗口", true, None::<&str>)
        .map_err(|e| e.to_string())?;
    let palette = MenuItem::with_id(app, "palette", "命令面板", true, None::<&str>)
        .map_err(|e| e.to_string())?;
    let clipboard_popup =
        MenuItem::with_id(app, "clipboard_popup", "剪贴板浮窗", true, None::<&str>)
            .map_err(|e| e.to_string())?;
    let sep1 = PredefinedMenuItem::separator(app).map_err(|e| e.to_string())?;
    let screenshot = MenuItem::with_id(app, "screenshot", "快捷截图与标注", true, None::<&str>)
        .map_err(|e| e.to_string())?;
    let color = MenuItem::with_id(app, "color", "屏幕取色器", true, None::<&str>)
        .map_err(|e| e.to_string())?;
    let ocr = MenuItem::with_id(app, "ocr", "截图 OCR 识别", true, None::<&str>)
        .map_err(|e| e.to_string())?;
    let pin = MenuItem::with_id(app, "pin", "贴图当前剪贴板图片", true, None::<&str>)
        .map_err(|e| e.to_string())?;
    let sep2 = PredefinedMenuItem::separator(app).map_err(|e| e.to_string())?;
    let clipboard = MenuItem::with_id(app, "clipboard", "剪贴板历史", true, None::<&str>)
        .map_err(|e| e.to_string())?;
    let note = MenuItem::with_id(app, "note", "悬浮便签", true, None::<&str>)
        .map_err(|e| e.to_string())?;
    let keep_awake = MenuItem::with_id(app, "keep_awake", "切换防休眠", true, None::<&str>)
        .map_err(|e| e.to_string())?;
    let sep3 = PredefinedMenuItem::separator(app).map_err(|e| e.to_string())?;
    let settings = MenuItem::with_id(app, "settings", "偏好设置", true, None::<&str>)
        .map_err(|e| e.to_string())?;
    let quit = MenuItem::with_id(app, "quit", "退出 Doraemon", true, None::<&str>)
        .map_err(|e| e.to_string())?;

    let menu = Menu::with_items(
        app,
        &[
            &show,
            &palette,
            &clipboard_popup,
            &sep1,
            &screenshot,
            &color,
            &ocr,
            &pin,
            &sep2,
            &clipboard,
            &note,
            &keep_awake,
            &sep3,
            &settings,
            &quit,
        ],
    )
    .map_err(|e| e.to_string())?;

    let icon = Image::from_bytes(include_bytes!("../icons/tray.png"))
        .map_err(|e| format!("Failed to load tray icon: {e}"))?;

    TrayIconBuilder::with_id(TRAY_ID)
        .icon(icon)
        .tooltip("Doraemon 工具箱")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| {
            let id = event.id.as_ref();
            match id {
                "show" => {
                    let _ = commands::system::show_main_window_internal(app, None);
                }
                "palette" => {
                    let handle = app.clone();
                    tauri::async_runtime::spawn(async move {
                        let _ = commands::system::toggle_palette_window_internal(&handle);
                    });
                }
                "clipboard_popup" => {
                    let handle = app.clone();
                    tauri::async_runtime::spawn(async move {
                        let _ = commands::system::toggle_clipboard_window_internal(&handle);
                    });
                }
                "screenshot" => {
                    let _ = app.emit("doraemon://navigate", "screenshot");
                    let _ = app.emit("doraemon://trigger-action", "screenshot");
                }
                "color" => {
                    let _ = app.emit("doraemon://navigate", "color-picker");
                    let _ = app.emit("doraemon://trigger-action", "color-picker");
                }
                "ocr" => {
                    let _ = app.emit("doraemon://navigate", "ocr");
                    let _ = app.emit("doraemon://trigger-action", "ocr");
                }
                "pin" => {
                    let _ = app.emit("doraemon://trigger-action", "pin-clipboard");
                    let _ =
                        commands::system::show_main_window_internal(app, Some("pin".to_string()));
                }
                "clipboard" => {
                    let _ = commands::system::show_main_window_internal(
                        app,
                        Some("clipboard".to_string()),
                    );
                }
                "note" => {
                    let _ = commands::system::show_main_window_internal(
                        app,
                        Some("sticky-notes".to_string()),
                    );
                }
                "keep_awake" => {
                    let state = app.state::<AppState>();
                    let currently_active = state
                        .keep_awake
                        .lock()
                        .map(|mut k| {
                            commands::daily::refresh_keep_awake_if_expired(&mut k);
                            k.active
                        })
                        .unwrap_or(false);
                    let _ = commands::daily::set_keep_awake_internal(
                        app,
                        &state,
                        !currently_active,
                        None,
                        Some(true),
                    );
                }
                "settings" => {
                    let _ = commands::system::show_main_window_internal(
                        app,
                        Some("settings".to_string()),
                    );
                }
                "quit" => {
                    let state = app.state::<AppState>();
                    state.shutdown();
                    app.exit(0);
                }
                _ => {}
            }
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                let _ = commands::system::show_main_window_internal(tray.app_handle(), None);
            }
        })
        .build(app)
        .map_err(|e| e.to_string())?;

    Ok(())
}

pub fn set_tray_title(app: &AppHandle, title: Option<&str>) {
    if let Some(tray) = app.tray_by_id(TRAY_ID) {
        #[cfg(target_os = "macos")]
        {
            let _ = tray.set_title(title);
        }
        let tip = match title {
            Some(t) if !t.is_empty() => format!("Doraemon — {t}"),
            _ => "Doraemon 工具箱".to_string(),
        };
        let _ = tray.set_tooltip(Some(&tip));
    }
}
