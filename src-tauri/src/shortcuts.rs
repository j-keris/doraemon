use crate::commands;
use std::collections::HashMap;
use tauri::{AppHandle, Emitter};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, ShortcutState};

pub fn apply_shortcuts(app: &AppHandle, shortcuts: &HashMap<String, String>) {
    let gs = app.global_shortcut();
    let _ = gs.unregister_all();

    for (action, accel) in shortcuts {
        let trimmed = accel.trim();
        if trimmed.is_empty() {
            continue;
        }
        let action_key = action.clone();
        let _ = gs.on_shortcut(trimmed, move |app, _shortcut, event| {
            if event.state() != ShortcutState::Pressed {
                return;
            }
            match action_key.as_str() {
                "palette" => {
                    let _ = commands::system::toggle_palette_window_internal(app);
                }
                "screenshot" => {
                    let _ = commands::system::show_main_window_internal(
                        app,
                        Some("screenshot".to_string()),
                    );
                    let _ = app.emit("doraemon://trigger-action", "screenshot");
                }
                "color_picker" => {
                    let _ = commands::system::show_main_window_internal(
                        app,
                        Some("color-picker".to_string()),
                    );
                    let _ = app.emit("doraemon://trigger-action", "color-picker");
                }
                "ocr" => {
                    let _ =
                        commands::system::show_main_window_internal(app, Some("ocr".to_string()));
                    let _ = app.emit("doraemon://trigger-action", "ocr");
                }
                "pin_clipboard" => {
                    let _ =
                        commands::system::show_main_window_internal(app, Some("pin".to_string()));
                    let _ = app.emit("doraemon://trigger-action", "pin-clipboard");
                }
                "win_left" => {
                    let _ = commands::system::apply_window_preset_internal("left_half");
                }
                "win_right" => {
                    let _ = commands::system::apply_window_preset_internal("right_half");
                }
                "win_max" => {
                    let _ = commands::system::apply_window_preset_internal("maximize");
                }
                "win_center" => {
                    let _ = commands::system::apply_window_preset_internal("center");
                }
                _ => {}
            }
        });
    }
}
