pub mod autostart;
pub mod commands;
pub mod db;
pub mod http;
pub mod models;
pub mod shortcuts;
pub mod sync;
pub mod translate_bridge;
pub mod tray;
pub mod vpn;
pub mod window_reveal;

use db::{AppState, Database};
use std::sync::atomic::{AtomicU8, Ordering};
use std::sync::Arc;
use tauri::webview::PageLoadEvent;
use tauri::{Manager, WindowEvent};
use tauri_plugin_autostart::MacosLauncher;

pub fn apply_main_window_theme(win: &tauri::WebviewWindow, theme: &str) {
    let target_theme = match theme {
        "dark" => Some(tauri::Theme::Dark),
        "light" => Some(tauri::Theme::Light),
        _ => None,
    };
    let _ = win.set_theme(target_theme);
    let is_dark = match target_theme {
        Some(tauri::Theme::Dark) => true,
        Some(_) => false,
        None => matches!(win.theme(), Ok(tauri::Theme::Dark)),
    };
    let bg = if is_dark {
        tauri::window::Color(0x18, 0x18, 0x18, 0xFF)
    } else {
        tauri::window::Color(0xF2, 0xF2, 0xED, 0xFF)
    };
    let _ = win.set_background_color(Some(bg));
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // 0=booting, 1=show_when_loaded, 2=loaded_before_setup, 3=done
    let main_launch_state = Arc::new(AtomicU8::new(0));
    let setup_launch_state = main_launch_state.clone();
    let load_launch_state = main_launch_state;

    tauri::Builder::default()
        .register_uri_scheme_protocol("capture-frame", |ctx, request| {
            let reject = |status: u16| {
                tauri::http::Response::builder()
                    .status(status)
                    .header("Cache-Control", "no-store")
                    .body(Vec::new())
                    .unwrap_or_else(|_| tauri::http::Response::new(Vec::new()))
            };

            if request.method() != tauri::http::Method::GET {
                return reject(405);
            }

            let caller_label = ctx.webview_label();
            if !commands::system::is_capture_label(caller_label) {
                return reject(403);
            }

            let app = ctx.app_handle();
            // Strictly require a validated Origin header (no missing-origin or wildcard fallback).
            let allowed_origin = match request.headers().get("origin").and_then(|v| v.to_str().ok())
            {
                Some(origin) if commands::system::is_allowed_capture_origin(app, origin) => {
                    origin.to_string()
                }
                _ => return reject(403),
            };

            let key = request.uri().path().trim_start_matches('/');
            if key.is_empty()
                || key.len() > 64
                || !key
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-')
            {
                return reject(400);
            }

            let frame_bytes = app
                .try_state::<AppState>()
                .and_then(|state| state.capture_session.lock().ok().and_then(|session| {
                    if !session.active {
                        return None;
                    }
                    let entry = session.frames.get(key)?;
                    if entry.owner_label != caller_label || entry.gen != session.gen {
                        return None;
                    }
                    Some(Arc::clone(&entry.bytes))
                }));

            let Some(bytes) = frame_bytes else {
                return reject(404);
            };

            tauri::http::Response::builder()
                .status(200)
                .header("Content-Type", "image/bmp")
                .header("Cache-Control", "no-store")
                .header("Access-Control-Allow-Origin", allowed_origin)
                .header("Vary", "Origin")
                .body(bytes.as_ref().clone())
                .unwrap_or_else(|_| reject(500))
        })
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .plugin(tauri_plugin_autostart::init(
            MacosLauncher::AppleScript,
            Some(vec!["--minimized"]),
        ))
        .setup(move |app| {
            let data_dir = app
                .path()
                .app_data_dir()
                .map_err(|e| format!("Could not resolve app data dir: {e}"))?;
            let database = Database::open(data_dir)?;
            let mut settings = database.load_settings();
            autostart::reconcile_on_startup(app.handle(), &database, &mut settings);
            let state = AppState::new(database);
            let db_for_hygiene = state.db.clone();
            app.manage(state);

            // Background startup hygiene for orphaned temp/pin/partial/clipboard files.
            tauri::async_runtime::spawn_blocking(move || {
                db_for_hygiene.cleanup_orphaned_temp_files();
            });

            if let Err(e) = tray::setup_tray(app.handle(), &settings.menubar) {
                eprintln!("[doraemon] tray setup warning: {e}");
            }

            let shortcut_warnings = shortcuts::apply_shortcuts(app.handle(), &settings.shortcuts);
            if !shortcut_warnings.is_empty() {
                eprintln!("[doraemon] shortcut warnings: {}", shortcut_warnings.join("; "));
            }
            commands::clipboard::spawn_clipboard_watcher(app.handle().clone());
            commands::ai::sync_selection_monitor(app.handle(), settings.ai.selection_enabled);
            commands::sync::init_sync_background(app.handle().clone());
            commands::vpn::init_vpn_auto_connect(app.handle().clone());
            translate_bridge::init_translate_bridge(app.handle().clone());

            let start_minimized = settings.start_minimized
                || std::env::args().any(|a| a == "--minimized")
                || autostart::was_launched_as_login_item();
            if start_minimized {
                setup_launch_state.store(3, Ordering::SeqCst);
                if let Some(win) = app.get_webview_window("main") {
                    let _ = win.hide();
                }
                tray::sync_macos_activation_policy(app.handle(), &settings.menubar);
            } else if let Ok(win) = commands::system::get_or_create_main_window(app.handle(), false)
            {
                apply_main_window_theme(&win, &settings.theme);
                if setup_launch_state
                    .compare_exchange(0, 1, Ordering::SeqCst, Ordering::SeqCst)
                    .is_ok()
                {
                    let fallback_state = setup_launch_state.clone();
                    let fallback_app = app.handle().clone();
                    tauri::async_runtime::spawn(async move {
                        tokio::time::sleep(std::time::Duration::from_millis(1200)).await;
                        if fallback_state
                            .compare_exchange(1, 3, Ordering::SeqCst, Ordering::SeqCst)
                            .is_ok()
                        {
                            let _ =
                                commands::system::show_main_window_internal(&fallback_app, None);
                        }
                    });
                } else if setup_launch_state
                    .compare_exchange(2, 3, Ordering::SeqCst, Ordering::SeqCst)
                    .is_ok()
                {
                    let _ = commands::system::show_main_window_internal(app.handle(), None);
                }
            }
            Ok(())
        })
        .on_page_load(move |webview, payload| {
            if webview.label() == "main"
                && matches!(payload.event(), PageLoadEvent::Finished)
                && load_launch_state
                    .compare_exchange(0, 2, Ordering::SeqCst, Ordering::SeqCst)
                    .is_err()
                && load_launch_state
                    .compare_exchange(1, 3, Ordering::SeqCst, Ordering::SeqCst)
                    .is_ok()
            {
                // Webview::show() only unhides the WKWebView subview; show the outer NSWindow.
                let _ = commands::system::show_main_window_internal(webview.app_handle(), None);
            }
        })
        .on_window_event(|window, event| {
            if let WindowEvent::Destroyed = event {
                commands::system::mark_window_destroyed(window.label());
                window_reveal::on_window_destroyed(window.label());
                if window.label() == "main" {
                    window
                        .app_handle()
                        .state::<AppState>()
                        .main_window_visible
                        .store(false, Ordering::Relaxed);
                }
                return;
            }
            if let WindowEvent::Focused(focused) = event {
                if window.label() == "main" {
                    let state = window.app_handle().state::<AppState>();
                    if *focused {
                        state.main_window_visible.store(true, Ordering::Relaxed);
                        state.vpn_runtime.flush_if_visible(window.app_handle(), &state.db);
                        #[cfg(target_os = "macos")]
                        if !window_reveal::has_any_active_transient_popup(window.app_handle()) {
                            commands::system::maybe_restore_main_focus_on_space_change(
                                window.app_handle(),
                            );
                            tray::clear_macos_fullscreen_overlay_now(window.app_handle());
                        }
                    }
                }
            }
            if let WindowEvent::CloseRequested { api, .. } = event {
                if commands::system::is_destroying_window(window.label()) {
                    return;
                }
                if window.label() == "main" {
                    let state = window.app_handle().state::<AppState>();
                    let settings = state.db.load_settings();
                    // On non-macOS there is no Dock icon to reopen a hidden window if the tray icon is disabled.
                    let can_hide_to_tray = settings.minimize_to_tray
                        && (cfg!(target_os = "macos") || settings.menubar.enabled);
                    if can_hide_to_tray {
                        api.prevent_close();
                        let _ = window.hide();
                        state.main_window_visible.store(false, Ordering::Relaxed);
                        tray::sync_macos_activation_policy(window.app_handle(), &settings.menubar);
                    } else {
                        state.shutdown();
                        window.app_handle().exit(0);
                    }
                } else if window.label() == "clipboard" {
                    api.prevent_close();
                    commands::system::hide_clipboard_window_internal(window.app_handle(), true);
                } else if window.label() == "ai-popup" {
                    api.prevent_close();
                    commands::ai::hide_ai_popup_internal(window.app_handle(), true);
                } else if window.label() == "ibar" {
                    api.prevent_close();
                    tray::hide_ibar_window_internal(window.app_handle());
                } else if window.label() == "palette" {
                    api.prevent_close();
                    commands::system::hide_palette_window_internal(window.app_handle());
                } else if window.label() == "menubar" {
                    api.prevent_close();
                    commands::system::hide_menubar_window_internal(window.app_handle());
                } else if (window.label() == "capture" || window.label().starts_with("capture-"))
                    && !commands::system::is_destroying_capture_pool()
                {
                    api.prevent_close();
                    commands::system::hide_all_capture_windows_internal(window.app_handle(), true);
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            // system & window manager (#6, #29, settings)
            commands::system::get_settings,
            commands::system::save_settings,
            commands::system::get_platform_info,
            commands::system::open_permission_settings,
            commands::system::open_permissions_page,
            commands::system::get_signing_cert_status,
            commands::system::export_signing_cert,
            commands::system::open_signing_cert_in_keychain,
            commands::system::apply_window_preset,
            commands::system::show_main_window,
            window_reveal::reveal_transparent_window,
            commands::system::toggle_palette_window,
            commands::system::toggle_clipboard_window,
            commands::system::get_clipboard_window_state,
            commands::system::hide_clipboard_window,
            commands::system::set_clipboard_window_expanded,
            commands::system::set_clipboard_window_pinned,
            commands::system::set_clipboard_paste_stack_active,
            commands::system::toggle_menubar_window,
            commands::system::toggle_menubar_hidden_icons,
            commands::system::scan_ibar_items,
            commands::system::get_ibar_state,
            commands::system::hide_ibar_window,
            commands::system::set_ibar_pinned,
            commands::system::click_ibar_item,
            commands::system::set_ibar_item_visible,
            commands::system::expand_ibar_for_reorder,
            commands::system::open_menubar_settings,
            commands::system::get_menubar_status,
            commands::system::open_capture_window,
            commands::system::set_capture_windows_suspended,
            commands::system::get_last_capture,
            commands::system::get_capture_snapshot,
            commands::system::get_capture_overlay_state,
            commands::system::close_all_capture_windows,
            commands::system::inspect_capture_element,
            commands::system::close_window_by_label,
            commands::system::export_app_data,
            commands::system::import_app_data,
            commands::system::save_text_file,
            // clipboard (#1)
            commands::clipboard::list_clipboard,
            commands::clipboard::get_clipboard_item,
            commands::clipboard::toggle_clipboard_pin,
            commands::clipboard::update_clipboard_item_text,
            commands::clipboard::delete_clipboard_item,
            commands::clipboard::clear_clipboard_history,
            commands::clipboard::copy_text_to_clipboard,
            commands::clipboard::copy_sensitive_text,
            commands::clipboard::copy_image_base64_to_clipboard,
            commands::clipboard::copy_clipboard_item,
            commands::clipboard::paste_clipboard_item,
            commands::clipboard::get_clipboard_app_icons,
            commands::clipboard::check_clipboard_paste_permission,
            commands::clipboard::get_clipboard_image_data_url,
            commands::clipboard::get_current_clipboard_image,
            // capture / pin / color picker (#2, #3, #4)
            commands::capture::capture_screen,
            commands::capture::save_data_url_image,
            commands::capture::create_pin_window,
            commands::capture::list_pins,
            commands::capture::get_pin_item,
            commands::capture::close_pin_window,
            commands::capture::set_pin_click_through,
            commands::capture::list_color_history,
            commands::capture::add_color_history,
            commands::capture::delete_color_history,
            commands::capture::clear_color_history,
            // ocr (#5)
            commands::ocr::run_ocr,
            // snippets (#7)
            commands::snippets::list_snippets,
            commands::snippets::upsert_snippet,
            commands::snippets::delete_snippet,
            commands::snippets::render_and_copy_snippet,
            // media (#8, #9, #10, #13)
            commands::media::convert_images,
            commands::media::generate_qr_svg,
            commands::media::decode_qr_image,
            commands::media::generate_app_icons,
            commands::media::get_recorder_status,
            commands::media::start_screen_recording,
            commands::media::stop_screen_recording,
            // files (#11, #12)
            commands::files::list_folder_files,
            commands::files::execute_batch_rename,
            commands::files::undo_last_batch_rename,
            commands::files::has_undo_batch_rename,
            commands::files::compute_file_hashes,
            commands::files::compute_text_hashes,
            // daily (#23 - #27)
            commands::daily::list_sticky_notes,
            commands::daily::get_sticky_note,
            commands::daily::upsert_sticky_note,
            commands::daily::delete_sticky_note,
            commands::daily::open_sticky_note_window,
            commands::daily::translate_text,
            commands::daily::get_translator_api_key_status,
            commands::daily::save_translator_api_key,
            commands::daily::delete_translator_api_key,
            commands::daily::list_translation_history,
            commands::daily::clear_translation_history,
            commands::daily::get_keep_awake_status,
            commands::daily::set_keep_awake,
            commands::daily::get_pomodoro_stats,
            commands::daily::record_pomodoro_session,
            commands::daily::update_tray_status,
            commands::daily::list_listening_ports,
            commands::daily::kill_process_by_pid,
            commands::daily::read_system_hosts,
            commands::daily::save_hosts_profile,
            commands::daily::delete_hosts_profile,
            commands::daily::apply_system_hosts,
            commands::daily::get_network_info,
            // tailscale file sync (#30)
            commands::sync::get_tailscale_status,
            commands::sync::get_sync_overview,
            commands::sync::restart_sync_server,
            commands::sync::start_sync_pairing,
            commands::sync::pair_with_peer,
            commands::sync::list_sync_peers,
            commands::sync::remove_sync_peer,
            commands::sync::ping_sync_peer,
            commands::sync::list_remote_folders,
            commands::sync::list_sync_folders,
            commands::sync::upsert_sync_folder,
            commands::sync::delete_sync_folder,
            commands::sync::set_sync_folder_paused,
            commands::sync::preview_sync_folder,
            commands::sync::run_sync_folder,
            commands::sync::run_sync_all,
            commands::sync::cancel_sync_folder,
            commands::sync::list_sync_conflicts,
            commands::sync::get_sync_conflict_diff,
            commands::sync::resolve_sync_conflict,
            commands::sync::list_sync_trash,
            commands::sync::restore_sync_trash_item,
            commands::sync::purge_sync_trash,
            commands::sync::list_sync_logs,
            // AI selection analysis & OpenAI-compatible streaming
            commands::ai::get_ai_key_status,
            commands::ai::save_ai_api_key,
            commands::ai::import_ai_key_from_translator,
            commands::ai::fetch_ai_models,
            commands::ai::test_ai_connection,
            commands::ai::start_ai_chat_stream,
            commands::ai::cancel_ai_stream,
            commands::ai::get_ai_popup_state,
            commands::ai::open_ai_popup_with_text,
            commands::ai::hide_ai_popup,
            commands::ai::set_ai_popup_mode,
            commands::ai::set_ai_popup_pinned,
            commands::ai::paste_ai_result,
            commands::ai::trigger_ai_selection_shortcut,
            commands::ai::list_selectable_apps,
            commands::ai::open_ai_settings,
            // translate bridge & shared cache
            translate_bridge::get_translate_bridge_status,
            translate_bridge::export_chrome_extension,
            translate_bridge::lookup_translation_cache,
            translate_bridge::save_translation_cache,
            translate_bridge::clear_translation_cache,
            // local OpenVPN (#33)
            commands::vpn::vpn_list,
            commands::vpn::vpn_logs,
            commands::vpn::vpn_logs_subscribe,
            commands::vpn::vpn_logs_unsubscribe,
            commands::vpn::vpn_save,
            commands::vpn::vpn_set_auto_connect,
            commands::vpn::vpn_edit,
            commands::vpn::vpn_delete,
            commands::vpn::vpn_action,
            commands::vpn::vpn_diagnostics,
            commands::vpn::vpn_helper,
        ])
        .build(tauri::generate_context!())
        .expect("error while building Doraemon application")
        .run(|app, event| match event {
            tauri::RunEvent::Exit => {
                let state = app.state::<AppState>();
                state.shutdown();
            }
            #[cfg(target_os = "macos")]
            tauri::RunEvent::Reopen {
                has_visible_windows: false,
                ..
            } => {
                let _ = commands::system::show_main_window_internal(app, None);
            }
            _ => {}
        });
}
