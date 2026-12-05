use crate::commands;
use std::collections::{HashMap, HashSet};
use tauri::{AppHandle, Emitter};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, ShortcutState};

pub fn apply_shortcuts(app: &AppHandle, shortcuts: &HashMap<String, String>) -> Vec<String> {
    let gs = app.global_shortcut();
    let _ = gs.unregister_all();

    let mut warnings = Vec::new();
    let mut seen: HashMap<String, String> = HashMap::new();
    let mut entries: Vec<(&String, &String)> = shortcuts.iter().collect();
    entries.sort_by(|a, b| a.0.cmp(b.0));

    let mut warned_dups: HashSet<String> = HashSet::new();

    for (action, accel) in entries {
        let trimmed = accel.trim();
        if trimmed.is_empty() {
            continue;
        }
        let norm = trimmed.to_ascii_lowercase();
        if let Some(prev_action) = seen.get(&norm) {
            if warned_dups.insert(format!("{action}:{norm}")) {
                warnings.push(format!(
                    "快捷键 {trimmed} 冲突（{prev_action} 与 {action} 重复）"
                ));
            }
            continue;
        }
        seen.insert(norm, action.clone());

        let action_key = action.clone();
        if let Err(e) = gs.on_shortcut(trimmed, move |app, _shortcut, event| {
            if event.state() != ShortcutState::Pressed {
                return;
            }
            match action_key.as_str() {
                "palette" => {
                    let handle = app.clone();
                    tauri::async_runtime::spawn(async move {
                        let _ = commands::system::toggle_palette_window_internal(&handle);
                    });
                }
                "clipboard" => {
                    let handle = app.clone();
                    tauri::async_runtime::spawn(async move {
                        let _ = commands::system::toggle_clipboard_window_internal(&handle);
                    });
                }
                "screenshot" => {
                    let _ = app.emit("doraemon://navigate", "screenshot");
                    let _ = app.emit("doraemon://trigger-action", "screenshot");
                }
                "color_picker" => {
                    let _ = app.emit("doraemon://navigate", "color-picker");
                    let _ = app.emit("doraemon://trigger-action", "color-picker");
                }
                "ocr" => {
                    let _ = app.emit("doraemon://navigate", "ocr");
                    let _ = app.emit("doraemon://trigger-action", "ocr");
                }
                "pin_clipboard" => {
                    let _ =
                        commands::system::show_main_window_internal(app, Some("pin".to_string()));
                    let _ = app.emit("doraemon://trigger-action", "pin-clipboard");
                }
                "win_left" | "win_right" | "win_max" | "win_center" => {
                    let preset = match action_key.as_str() {
                        "win_left" => "left_half",
                        "win_right" => "right_half",
                        "win_max" => "maximize",
                        _ => "center",
                    };
                    std::thread::spawn(move || {
                        let _ = commands::system::apply_window_preset_internal(preset);
                    });
                }
                _ => {}
            }
        }) {
            warnings.push(format!("快捷键 {action} ({trimmed}) 注册失败: {e}"));
        }
    }

    warnings
}
