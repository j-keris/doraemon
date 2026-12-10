use crate::commands;
use crate::db::AppState;
use crate::models::{IBarScanSnapshot, IBarWindowPayload, MenubarConfig};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
#[cfg(target_os = "macos")]
use tauri::{LogicalPosition, LogicalSize, WebviewUrl, WebviewWindowBuilder};
use tauri::{
    image::Image,
    menu::{Menu, MenuItem, PredefinedMenuItem, Submenu},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Emitter, Manager, Rect,
};

pub const TRAY_ID: &str = "doraemon-tray";

#[cfg(target_os = "macos")]
static IBAR_SEQ: AtomicU64 = AtomicU64::new(0);
static IBAR_GEN: AtomicU64 = AtomicU64::new(0);
static IBAR_VISIBLE: AtomicBool = AtomicBool::new(false);
static IBAR_PINNED: AtomicBool = AtomicBool::new(false);
static IBAR_LAST_PAYLOAD: OnceLock<Mutex<Option<IBarWindowPayload>>> = OnceLock::new();
#[cfg(target_os = "macos")]
static IBAR_LAST_FRAME: OnceLock<Mutex<(f64, f64, f64, f64)>> = OnceLock::new();
#[cfg(target_os = "macos")]
static HIDDEN_BAR_LOCK: OnceLock<Mutex<()>> = OnceLock::new();

#[cfg(target_os = "macos")]
fn lock_hidden_bar() -> std::sync::MutexGuard<'static, ()> {
    HIDDEN_BAR_LOCK
        .get_or_init(|| Mutex::new(()))
        .lock()
        .unwrap_or_else(|e| e.into_inner())
}

#[allow(clippy::too_many_arguments)]
pub fn compute_ibar_subbar_bounds(
    anchor_x: f64,
    anchor_y: f64,
    anchor_w: f64,
    anchor_h: f64,
    item_count: usize,
    compact: bool,
    mon_x: f64,
    mon_y: f64,
    mon_w: f64,
    mon_h: f64,
) -> (f64, f64, f64, f64) {
    const EDGE: f64 = 12.0;
    const GAP: f64 = 4.0;
    const HEIGHT: f64 = 58.0;

    let max_w = (mon_w - EDGE * 2.0).clamp(220.0, 780.0);
    let desired_w = if item_count == 0 {
        326.0
    } else {
        let slot = if compact { 42.0 } else { 50.0 };
        let controls_and_pad = 148.0;
        (item_count as f64 * slot + controls_and_pad).max(220.0)
    };
    let w = desired_w.min(max_w).round();
    let h = HEIGHT;

    // Right-align subbar under trigger icon (classic iBar / Ice placement), clamped within display.
    let min_x = mon_x + EDGE;
    let max_x = (mon_x + mon_w - w - EDGE).max(min_x);
    let raw_x = anchor_x + anchor_w + 18.0 - w;
    let x = raw_x.clamp(min_x, max_x).round();

    let min_y = mon_y + 2.0;
    let max_y = (mon_y + mon_h - h - EDGE).max(min_y);
    let y = (anchor_y + anchor_h + GAP).clamp(min_y, max_y).round();
    (x, y, w, h)
}

#[cfg(target_os = "macos")]
mod hidden_bar {
    use super::*;

    static APP_HANDLE: OnceLock<AppHandle> = OnceLock::new();

    extern "C" {
        fn doraemon_hidden_bar_free_str(ptr: *mut std::ffi::c_char);
        fn doraemon_hidden_bar_set_event_callback(
            cb: extern "C" fn(i32, bool, bool, f64, f64, f64, f64),
        );
        fn doraemon_hidden_bar_configure(
            enabled: bool,
            collapsed: bool,
            always_hidden_enabled: bool,
            reveal_always_hidden: bool,
            trigger_style: *const std::ffi::c_char,
            hover_expand: bool,
            auto_collapse_secs: i32,
            subbar_mode: bool,
        );
        fn doraemon_hidden_bar_set_subbar_state(
            x: f64,
            y: f64,
            w: f64,
            h: f64,
            visible: bool,
            pinned: bool,
        );
        fn doraemon_hidden_bar_toggle_rect(
            out_x: *mut f64,
            out_y: *mut f64,
            out_w: *mut f64,
            out_h: *mut f64,
        ) -> bool;
        fn doraemon_hidden_bar_toggle_inline(reveal_always_hidden: bool);
        fn doraemon_hidden_bar_expand_for_reorder(seconds: i32);
        fn doraemon_hidden_bar_scan_items_json(
            capture_images: bool,
            temporary_expand: bool,
        ) -> *mut std::ffi::c_char;
        fn doraemon_hidden_bar_click_item(
            window_id: u32,
            right_click: bool,
            recollapse_secs: i32,
        ) -> bool;
        fn doraemon_hidden_bar_set_item_visible(
            window_id: u32,
            expected_pid: i32,
            visible: bool,
            out_scan_json: *mut *mut std::ffi::c_char,
        ) -> i32;
        fn doraemon_sel_order_front_inactive(ns_win_ptr: *mut std::ffi::c_void);
    }

    fn take_str(ptr: *mut std::ffi::c_char) -> Option<String> {
        if ptr.is_null() {
            return None;
        }
        unsafe {
            let s = std::ffi::CStr::from_ptr(ptr).to_string_lossy().into_owned();
            doraemon_hidden_bar_free_str(ptr);
            Some(s)
        }
    }

    extern "C" fn on_native_event(
        kind: i32,
        collapsed: bool,
        _option_held: bool,
        ax: f64,
        ay: f64,
        aw: f64,
        ah: f64,
    ) {
        let Some(app) = APP_HANDLE.get().cloned() else {
            return;
        };
        let anchor = if aw > 0.0 && ah > 0.0 {
            Some((ax, ay, aw, ah))
        } else {
            None
        };
        match kind {
            1 => {
                // Click in subbar mode: if top bar was expanded (first setup / reorder), collapse it first;
                // otherwise toggle the floating second-row bar cleanly below the trigger.
                std::thread::spawn(move || {
                    let state = app.state::<AppState>();
                    let mut collapsed_now = false;
                    let updated = state.db.update_settings(|s| {
                        if !s.menubar.hidden_bar_collapsed {
                            s.menubar.hidden_bar_collapsed = true;
                            collapsed_now = true;
                        }
                    });
                    if collapsed_now {
                        if let Ok(mut settings) = updated {
                            crate::db::migrate_legacy_translator_api_key(&state.db, &mut settings);
                            apply(&settings.menubar);
                            let _ = app.emit("doraemon://settings-changed", &settings);
                        }
                        return;
                    }
                    if IBAR_VISIBLE.load(Ordering::SeqCst) {
                        hide_ibar_window_internal(&app);
                    } else {
                        let _ = show_ibar_window_internal(&app, anchor);
                    }
                });
            }
            2 => {
                // Hover in subbar mode: only open floating subbar when top bar is already collapsed.
                std::thread::spawn(move || {
                    let collapsed = app
                        .state::<AppState>()
                        .db
                        .load_settings()
                        .menubar
                        .hidden_bar_collapsed;
                    if collapsed && !IBAR_VISIBLE.load(Ordering::SeqCst) {
                        let _ = show_ibar_window_internal(&app, anchor);
                    }
                });
            }
            3 => {
                // Inline collapsed state changed (manual / auto-collapse / safety rollback).
                std::thread::spawn(move || {
                    let state = app.state::<AppState>();
                    if let Ok(mut settings) = state.db.update_settings(|s| {
                        s.menubar.hidden_bar_collapsed = collapsed;
                    }) {
                        crate::db::migrate_legacy_translator_api_key(&state.db, &mut settings);
                        let _ = app.emit("doraemon://settings-changed", &settings);
                    }
                });
            }
            4 => {
                // Outside click or Escape dismiss for non-activating subbar.
                let app_main = app.clone();
                let _ = app.run_on_main_thread(move || {
                    hide_ibar_window_internal(&app_main);
                });
            }
            _ => {}
        }
    }

    pub fn init(app: &AppHandle, cfg: &MenubarConfig) {
        let _ = APP_HANDLE.set(app.clone());
        unsafe {
            doraemon_hidden_bar_set_event_callback(on_native_event);
        }
        apply(cfg);
    }

    pub fn apply(cfg: &MenubarConfig) {
        let style_c = std::ffi::CString::new(cfg.hidden_bar_trigger_style.as_str())
            .unwrap_or_else(|_| std::ffi::CString::new("chevron").expect("valid cstr"));
        let is_subbar = cfg.hidden_bar_mode != "inline";
        // In subbar mode, keep the top separator collapsed so icons stay off the notch
        // unless the user explicitly triggers reorder/Option-click.
        let collapsed = cfg.hidden_bar_enabled && cfg.hidden_bar_collapsed;
        unsafe {
            doraemon_hidden_bar_configure(
                cfg.hidden_bar_enabled,
                collapsed,
                cfg.hidden_bar_always_hidden_enabled,
                false,
                style_c.as_ptr(),
                cfg.hidden_bar_hover_expand,
                cfg.hidden_bar_auto_collapse_secs.min(120) as i32,
                is_subbar,
            );
        }
    }

    pub fn toggle_inline(reveal_always_hidden: bool) {
        unsafe { doraemon_hidden_bar_toggle_inline(reveal_always_hidden) };
    }

    pub fn expand_for_reorder(seconds: i32) {
        unsafe { doraemon_hidden_bar_expand_for_reorder(seconds) };
    }

    pub fn toggle_rect() -> Option<(f64, f64, f64, f64)> {
        let (mut x, mut y, mut w, mut h) = (0.0, 0.0, 0.0, 0.0);
        let ok = unsafe { doraemon_hidden_bar_toggle_rect(&mut x, &mut y, &mut w, &mut h) };
        if ok && w > 0.0 && h > 0.0 {
            Some((x, y, w, h))
        } else {
            None
        }
    }

    pub fn set_subbar_state(x: f64, y: f64, w: f64, h: f64, visible: bool, pinned: bool) {
        unsafe { doraemon_hidden_bar_set_subbar_state(x, y, w, h, visible, pinned) };
    }

    pub fn scan_items(capture_images: bool, temporary_expand: bool) -> IBarScanSnapshot {
        let raw = unsafe {
            take_str(doraemon_hidden_bar_scan_items_json(
                capture_images,
                temporary_expand,
            ))
        };
        match raw {
            Some(s) => serde_json::from_str::<IBarScanSnapshot>(&s).unwrap_or_else(|e| {
                eprintln!("[ibar] failed to parse scan_items JSON: {e}");
                IBarScanSnapshot::default()
            }),
            None => IBarScanSnapshot::default(),
        }
    }

    pub fn click_item(window_id: u32, right_click: bool, recollapse_secs: i32) -> bool {
        unsafe { doraemon_hidden_bar_click_item(window_id, right_click, recollapse_secs) }
    }

    pub fn set_item_visible(
        window_id: u32,
        expected_pid: i32,
        visible: bool,
    ) -> (i32, Option<IBarScanSnapshot>) {
        let mut raw_ptr: *mut std::ffi::c_char = std::ptr::null_mut();
        let code = unsafe {
            doraemon_hidden_bar_set_item_visible(window_id, expected_pid, visible, &mut raw_ptr)
        };
        let snap = take_str(raw_ptr).and_then(|s| {
            serde_json::from_str::<IBarScanSnapshot>(&s)
                .map_err(|e| eprintln!("[ibar] failed to parse set_item_visible JSON: {e}"))
                .ok()
        });
        (code, snap)
    }

    pub fn order_front_inactive_on_main(win: &tauri::WebviewWindow) -> bool {
        crate::window_reveal::mark_window_shown(win.label());
        if let Ok(ns_win) = win.ns_window() {
            if !ns_win.is_null() {
                unsafe { doraemon_sel_order_front_inactive(ns_win) };
                return true;
            }
        }
        false
    }
}

pub fn is_ibar_visible() -> bool {
    IBAR_VISIBLE.load(Ordering::SeqCst)
}

pub fn get_ibar_state_internal() -> Option<IBarWindowPayload> {
    IBAR_LAST_PAYLOAD
        .get()
        .and_then(|m| m.lock().ok().and_then(|g| g.clone()))
}

pub fn hide_ibar_window_internal(app: &AppHandle) {
    crate::window_reveal::cancel_reveal("ibar");
    IBAR_GEN.fetch_add(1, Ordering::SeqCst);
    IBAR_VISIBLE.store(false, Ordering::SeqCst);
    #[cfg(target_os = "macos")]
    hidden_bar::set_subbar_state(0.0, 0.0, 0.0, 0.0, false, IBAR_PINNED.load(Ordering::SeqCst));
    if let Some(slot) = IBAR_LAST_PAYLOAD.get() {
        if let Ok(mut g) = slot.lock() {
            *g = None;
        }
    }
    if let Some(win) = app.get_webview_window("ibar") {
        crate::window_reveal::hide_transparent_window(&win);
    }
    commands::system::schedule_auxiliary_window_idle_destroy(app, "ibar", 90);
    commands::system::schedule_restore_main_focus_if_idle(app, 160);
    schedule_macos_fullscreen_overlay_release_check(app, 450);
}

pub fn set_ibar_pinned_internal(pinned: bool) -> bool {
    IBAR_PINNED.store(pinned, Ordering::SeqCst);
    #[cfg(target_os = "macos")]
    {
        let (x, y, w, h) = IBAR_LAST_FRAME
            .get()
            .and_then(|m| m.lock().ok().map(|g| *g))
            .unwrap_or((0.0, 0.0, 0.0, 0.0));
        hidden_bar::set_subbar_state(x, y, w, h, IBAR_VISIBLE.load(Ordering::SeqCst), pinned);
    }
    pinned
}

pub fn scan_ibar_items_internal(capture_images: bool, temporary_expand: bool) -> IBarScanSnapshot {
    #[cfg(target_os = "macos")]
    {
        let _guard = lock_hidden_bar();
        hidden_bar::scan_items(capture_images, temporary_expand)
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (capture_images, temporary_expand);
        IBarScanSnapshot::default()
    }
}

pub fn click_ibar_item_internal(
    app: &AppHandle,
    window_id: u32,
    right_click: bool,
) -> Result<bool, String> {
    #[cfg(target_os = "macos")]
    {
        let secs = app
            .state::<AppState>()
            .db
            .load_settings()
            .menubar
            .hidden_bar_auto_collapse_secs
            .clamp(6, 60) as i32;
        hide_ibar_window_internal(app);
        let _guard = lock_hidden_bar();
        Ok(hidden_bar::click_item(window_id, right_click, secs))
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (app, window_id, right_click);
        Ok(false)
    }
}

pub fn set_ibar_item_visible_internal(
    app: &AppHandle,
    window_id: u32,
    expected_pid: i32,
    visible: bool,
) -> Result<IBarScanSnapshot, String> {
    #[cfg(target_os = "macos")]
    {
        let _guard = lock_hidden_bar();
        hide_ibar_window_internal(app);
        match hidden_bar::set_item_visible(window_id, expected_pid, visible) {
            (0, Some(snap)) => Ok(snap),
            (0, None) => Ok(hidden_bar::scan_items(true, false)),
            (1, _) => Err("移动菜单栏图标需要 macOS「辅助功能」权限".to_string()),
            (2, _) => Err("请先开启下方「iBar 菜单栏图标收纳」".to_string()),
            (3, _) => Err("未找到该菜单栏图标，已自动刷新列表".to_string()),
            (4, _) => Err("顶部菜单栏当前隐藏、未展开或空间不足，请先显示顶栏后重试".to_string()),
            _ => Err("无法移动该图标（可能是系统固定图标不支持 ⌘ 拖拽，或拖拽时鼠标被移动）".to_string()),
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (app, window_id, expected_pid, visible);
        Err("菜单栏图标收纳仅支持 macOS".to_string())
    }
}

pub fn expand_ibar_for_reorder_internal(app: &AppHandle, seconds: u32) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        hide_ibar_window_internal(app);
        hidden_bar::expand_for_reorder(seconds.min(120) as i32);
        Ok(())
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (app, seconds);
        Err("菜单栏图标收纳仅支持 macOS".to_string())
    }
}

pub fn show_ibar_window_internal(
    app: &AppHandle,
    anchor: Option<(f64, f64, f64, f64)>,
) -> Result<(), String> {
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (app, anchor);
        return Err("菜单栏悬浮副栏仅支持 macOS".to_string());
    }

    #[cfg(target_os = "macos")]
    {
        let show_gen = IBAR_GEN.fetch_add(1, Ordering::SeqCst) + 1;
        commands::system::cancel_auxiliary_window_idle_destroy("ibar");
        let cfg = app.state::<AppState>().db.load_settings().menubar;
        let scan = {
            let _guard = lock_hidden_bar();
            // Re-check generation after acquiring lock so superseded hover/click requests skip scanning.
            if IBAR_GEN.load(Ordering::SeqCst) != show_gen {
                return Ok(());
            }
            hidden_bar::scan_items(true, true)
        };
        if IBAR_GEN.load(Ordering::SeqCst) != show_gen {
            return Ok(());
        }
        let always_hidden_count = scan
            .items
            .iter()
            .filter(|i| i.zone == "always_hidden")
            .count();
        let hidden_items: Vec<_> = scan
            .items
            .into_iter()
            .filter(|i| i.zone == "hidden")
            .collect();

        let seq = IBAR_SEQ.fetch_add(1, Ordering::SeqCst) + 1;
        let payload = IBarWindowPayload {
            seq,
            shape: cfg.hidden_bar_subbar_shape.clone(),
            compact: cfg.hidden_bar_compact_spacing,
            auto_collapse_secs: cfg.hidden_bar_auto_collapse_secs,
            pinned: IBAR_PINNED.load(Ordering::SeqCst),
            screen_recording: scan.screen_recording,
            accessibility: scan.accessibility,
            items: hidden_items,
            always_hidden_count,
        };
        let item_count = payload.items.len();
        let compact = payload.compact;

        let slot = IBAR_LAST_PAYLOAD.get_or_init(|| Mutex::new(None));
        if let Ok(mut guard) = slot.lock() {
            *guard = Some(payload.clone());
        }

        let (ax, ay, aw, ah) = anchor
            .or_else(hidden_bar::toggle_rect)
            .unwrap_or((1100.0, 0.0, 22.0, 26.0));
        let (mx, my, mw, mh) = commands::clipboard::macos_display_work_area(ax + aw * 0.5, ay + 4.0)
            .unwrap_or((0.0, 0.0, 1440.0, 900.0));
        // Menu bar lives above `visibleFrame.y`, so allow clamping right under the status bar.
        // When the menu bar is auto-hidden / slid off-top (e.g. y = -68), dock below the visible top edge.
        let effective_ay = if ay + ah < my - 28.0 { my - ah } else { ay };
        let top_y = my.min(effective_ay);
        let (x, y, w, h) = compute_ibar_subbar_bounds(
            ax,
            effective_ay,
            aw,
            ah,
            item_count,
            compact,
            mx,
            top_y,
            mw,
            mh + (my - top_y),
        );

        let frame_slot = IBAR_LAST_FRAME.get_or_init(|| Mutex::new((0.0, 0.0, 0.0, 0.0)));
        if let Ok(mut fg) = frame_slot.lock() {
            *fg = (x, y, w, h);
        }

        // Check fullscreen off the main thread before showing/creating the iBar subbar window.
        let _ = prepare_macos_fullscreen_overlay(
            app,
            Some((x + w * 0.5, y + h * 0.5)),
            false,
        );

        let app_main = app.clone();
        let _ = app.run_on_main_thread(move || {
            if IBAR_GEN.load(Ordering::SeqCst) != show_gen {
                return;
            }
            if let Some(win) = app_main.get_webview_window("ibar") {
                let _ = win.set_size(LogicalSize::new(w, h));
                let _ = win.set_position(LogicalPosition::new(x, y));
                let _ = win.set_visible_on_all_workspaces(true);
                if crate::window_reveal::is_webview_ready("ibar") {
                    crate::window_reveal::cancel_reveal("ibar");
                    let _ = app_main.emit_to("ibar", "doraemon://ibar-opened", payload);
                    if hidden_bar::order_front_inactive_on_main(&win) {
                        IBAR_VISIBLE.store(true, Ordering::SeqCst);
                        hidden_bar::set_subbar_state(
                            x,
                            y,
                            w,
                            h,
                            true,
                            IBAR_PINNED.load(Ordering::SeqCst),
                        );
                    }
                } else {
                    crate::window_reveal::arm_reveal(
                        &app_main,
                        "ibar",
                        Some(seq),
                        crate::window_reveal::DEFAULT_REVEAL_FALLBACK_MS,
                        Box::new(move |_app, reveal_win, _fb| {
                            if IBAR_GEN.load(Ordering::SeqCst) != show_gen {
                                return;
                            }
                            if hidden_bar::order_front_inactive_on_main(reveal_win) {
                                IBAR_VISIBLE.store(true, Ordering::SeqCst);
                                hidden_bar::set_subbar_state(
                                    x,
                                    y,
                                    w,
                                    h,
                                    true,
                                    IBAR_PINNED.load(Ordering::SeqCst),
                                );
                            }
                        }),
                    );
                    let _ = app_main.emit_to("ibar", "doraemon://ibar-opened", payload);
                }
                return;
            }

            // Arm reveal before building so IBarWindow commits its first transparent frame before ordering front.
            crate::window_reveal::arm_reveal(
                &app_main,
                "ibar",
                Some(seq),
                crate::window_reveal::DEFAULT_REVEAL_FALLBACK_MS,
                Box::new(move |_app, reveal_win, _fb| {
                    if IBAR_GEN.load(Ordering::SeqCst) != show_gen {
                        return;
                    }
                    if hidden_bar::order_front_inactive_on_main(reveal_win) {
                        IBAR_VISIBLE.store(true, Ordering::SeqCst);
                        hidden_bar::set_subbar_state(
                            x,
                            y,
                            w,
                            h,
                            true,
                            IBAR_PINNED.load(Ordering::SeqCst),
                        );
                    }
                }),
            );

            match WebviewWindowBuilder::new(
                &app_main,
                "ibar",
                WebviewUrl::App("index.html?window=ibar".into()),
            )
            .title("Doraemon iBar")
            .inner_size(w, h)
            .position(x, y)
            .decorations(false)
            .transparent(true)
            .initialization_script(crate::window_reveal::TRANSPARENT_INIT_SCRIPT)
            .always_on_top(true)
            .skip_taskbar(true)
            .resizable(false)
            .shadow(false)
            .focused(false)
            .accept_first_mouse(true)
            .visible(false)
            .build()
            {
                Ok(win) => {
                    if IBAR_GEN.load(Ordering::SeqCst) != show_gen {
                        crate::window_reveal::cancel_reveal("ibar");
                        let _ = win.hide();
                        return;
                    }
                    crate::window_reveal::configure_transparent_window(
                        &win,
                        crate::window_reveal::TransparentWindowStyle::POPUP_INACTIVE,
                        Some((x, y, w, h)),
                    );
                }
                Err(_) => {
                    crate::window_reveal::cancel_reveal("ibar");
                }
            }
        });
        Ok(())
    }
}

pub fn toggle_hidden_bar(app: &AppHandle) -> Result<bool, String> {
    #[cfg(target_os = "macos")]
    {
        let state = app.state::<AppState>();
        let mut enabled_now = false;
        let mut collapsed_now = false;
        let mut settings = state.db.update_settings(|s| {
            if !s.menubar.hidden_bar_enabled {
                // Enable in expanded state first so the user can Cmd-drag icons left of `|`.
                s.menubar.hidden_bar_enabled = true;
                s.menubar.hidden_bar_collapsed = false;
                enabled_now = true;
            } else if s.menubar.hidden_bar_mode != "inline" && !s.menubar.hidden_bar_collapsed {
                // In subbar mode, ensure top bar is collapsed before toggling the floating second row.
                s.menubar.hidden_bar_collapsed = true;
                collapsed_now = true;
            }
        })?;
        crate::db::migrate_legacy_translator_api_key(&state.db, &mut settings);
        if enabled_now {
            hidden_bar::apply(&settings.menubar);
            let _ = app.emit("doraemon://settings-changed", &settings);
            return Ok(false);
        }
        if settings.menubar.hidden_bar_mode != "inline" {
            if collapsed_now {
                hidden_bar::apply(&settings.menubar);
                let _ = app.emit("doraemon://settings-changed", &settings);
            }
            if IBAR_VISIBLE.load(Ordering::SeqCst)
                || crate::window_reveal::has_pending_reveal("ibar")
            {
                hide_ibar_window_internal(app);
                return Ok(true);
            }
            show_ibar_window_internal(app, None)?;
            return Ok(false);
        }
        let next = !settings.menubar.hidden_bar_collapsed;
        hidden_bar::toggle_inline(false);
        Ok(next)
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = app;
        Err("菜单栏图标收纳仅支持 macOS".to_string())
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TrayVisualState {
    Idle,
    Recording,
    SyncError,
    SyncConflict,
    Pomodoro,
    Syncing,
    KeepAwake,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedTrayVisual {
    pub state: TrayVisualState,
    pub active_count: usize,
    pub multi_dot: bool,
    pub title: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct AppliedTrayVisual {
    state: TrayVisualState,
    is_template: bool,
    multi_dot: bool,
    title: Option<String>,
    tooltip: String,
}

static LAST_TRAY_VISUAL: OnceLock<Mutex<Option<AppliedTrayVisual>>> = OnceLock::new();
#[cfg(any(target_os = "macos", test))]
const ACTIVATION_POLICY_REGULAR: u8 = 1;
#[cfg(any(target_os = "macos", test))]
const ACTIVATION_POLICY_ACCESSORY: u8 = 2;
#[cfg(target_os = "macos")]
static LAST_ACTIVATION_POLICY: std::sync::atomic::AtomicU8 = std::sync::atomic::AtomicU8::new(0);
#[cfg(target_os = "macos")]
static ACTIVATION_POLICY_GEN: AtomicU64 = AtomicU64::new(0);
#[cfg(target_os = "macos")]
static FULLSCREEN_ACCESSORY_OVERRIDE: AtomicBool = AtomicBool::new(false);
#[cfg(target_os = "macos")]
static FULLSCREEN_RELEASE_GEN: AtomicU64 = AtomicU64::new(0);
#[cfg(target_os = "macos")]
static FULLSCREEN_OVERLAY_APP: OnceLock<AppHandle> = OnceLock::new();

#[cfg(target_os = "macos")]
mod macos_fullscreen_policy {
    use super::*;

    extern "C" {
        fn doraemon_win_set_fullscreen_policy_callback(cb: extern "C" fn(bool));
        fn doraemon_win_install_workspace_observers(cb: extern "C" fn(bool));
        fn doraemon_win_is_frontmost_fullscreen() -> bool;
        fn doraemon_win_detect_fullscreen_space(
            has_point: bool,
            x: f64,
            y: f64,
            check_all_displays: bool,
        ) -> bool;
        fn doraemon_win_ensure_accessory_for_fullscreen(
            has_point: bool,
            x: f64,
            y: f64,
            check_all_displays: bool,
            out_policy_changed: *mut bool,
        ) -> bool;
        fn doraemon_win_force_accessory_override(out_policy_changed: *mut bool);
    }

    extern "C" fn on_native_fullscreen_policy(entered_accessory: bool) {
        if entered_accessory {
            FULLSCREEN_ACCESSORY_OVERRIDE.store(true, Ordering::SeqCst);
            LAST_ACTIVATION_POLICY.store(ACTIVATION_POLICY_ACCESSORY, Ordering::SeqCst);
            ACTIVATION_POLICY_GEN.fetch_add(1, Ordering::SeqCst);
            if let Some(app) = FULLSCREEN_OVERLAY_APP.get() {
                schedule_macos_fullscreen_overlay_release_check(app, 2000);
            } else {
                FULLSCREEN_RELEASE_GEN.fetch_add(1, Ordering::SeqCst);
            }
        }
    }

    extern "C" fn on_native_workspace_change(is_wake_or_session: bool) {
        let Some(app) = FULLSCREEN_OVERLAY_APP.get().cloned() else {
            return;
        };
        crate::shortcuts::ensure_double_tap_listener_healthy(&app, is_wake_or_session);
        commands::system::maybe_restore_main_focus_on_space_change(&app);
        if FULLSCREEN_ACCESSORY_OVERRIDE.load(Ordering::SeqCst) {
            schedule_macos_fullscreen_overlay_release_check(&app, 420);
        }
    }

    pub fn install(app: &AppHandle) {
        let _ = FULLSCREEN_OVERLAY_APP.set(app.clone());
        unsafe {
            doraemon_win_set_fullscreen_policy_callback(on_native_fullscreen_policy);
            doraemon_win_install_workspace_observers(on_native_workspace_change);
        }
    }

    pub fn detect_fullscreen(anchor: Option<(f64, f64)>, check_all_displays: bool) -> bool {
        let (has_point, x, y) = match anchor {
            Some((px, py)) if px.is_finite() && py.is_finite() => (true, px, py),
            _ => (false, 0.0, 0.0),
        };
        unsafe { doraemon_win_detect_fullscreen_space(has_point, x, y, check_all_displays) }
    }

    pub fn force_accessory_override() {
        let mut changed = false;
        unsafe {
            doraemon_win_force_accessory_override(&mut changed);
        }
    }

    pub fn ensure_accessory(anchor: Option<(f64, f64)>, check_all_displays: bool) -> bool {
        let (has_point, x, y) = match anchor {
            Some((px, py)) if px.is_finite() && py.is_finite() => (true, px, py),
            _ => (false, 0.0, 0.0),
        };
        let mut changed = false;
        unsafe {
            doraemon_win_ensure_accessory_for_fullscreen(
                has_point,
                x,
                y,
                check_all_displays,
                &mut changed,
            )
        }
    }

    pub fn is_frontmost_fullscreen() -> bool {
        unsafe { doraemon_win_is_frontmost_fullscreen() }
    }
}

#[derive(Debug, Clone, Default)]
pub struct TrayStatusState {
    pub pomodoro: Option<String>,
    pub keep_awake: bool,
    pub recording: bool,
    pub sync_badge: String, // "idle" | "syncing" | "conflict" | "error" | "offline"
    pub sync_detail: Option<String>,
}

/// Resolve all active status signals into a single highest-priority tray icon.
/// Priority: Recording > SyncError > SyncConflict > Pomodoro > Syncing > KeepAwake > Idle.
pub fn resolve_tray_visual(state: &TrayStatusState, cfg: &MenubarConfig) -> ResolvedTrayVisual {
    if cfg.title_mode == "icon_only" {
        return ResolvedTrayVisual {
            state: TrayVisualState::Idle,
            active_count: 0,
            multi_dot: false,
            title: None,
        };
    }

    let pomodoro_text = state
        .pomodoro
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);

    let mut active: Vec<TrayVisualState> = Vec::with_capacity(6);
    if state.recording && cfg.title_show_recorder {
        active.push(TrayVisualState::Recording);
    }
    if cfg.title_show_sync && state.sync_badge == "error" {
        active.push(TrayVisualState::SyncError);
    }
    if cfg.title_show_sync && state.sync_badge == "conflict" {
        active.push(TrayVisualState::SyncConflict);
    }
    if cfg.title_show_pomodoro && pomodoro_text.is_some() {
        active.push(TrayVisualState::Pomodoro);
    }
    if cfg.title_show_sync && state.sync_badge == "syncing" {
        active.push(TrayVisualState::Syncing);
    }
    if state.keep_awake && cfg.title_show_keep_awake {
        active.push(TrayVisualState::KeepAwake);
    }

    let winner = active.first().copied().unwrap_or(TrayVisualState::Idle);
    let active_count = active.len();
    let multi_dot = cfg.status_show_multi_dot && active_count >= 2;
    let title = if winner == TrayVisualState::Pomodoro && cfg.title_show_pomodoro_text {
        pomodoro_text
    } else {
        None
    };

    ResolvedTrayVisual {
        state: winner,
        active_count,
        multi_dot,
        title,
    }
}

/// Pure coordinator returning optional compact text alongside the single tray icon.
/// Only emits Pomodoro digits when Pomodoro is the winning state and the user enabled digits.
pub fn format_tray_title(state: &TrayStatusState, cfg: &MenubarConfig) -> Option<String> {
    resolve_tray_visual(state, cfg).title
}

pub fn format_tray_tooltip(state: &TrayStatusState) -> String {
    let mut notes: Vec<String> = Vec::new();
    if state.recording {
        notes.push("录屏中".to_string());
    }
    if let Some(p) = state.pomodoro.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        notes.push(format!("番茄钟 {p}"));
    }
    if let Some(detail) = state.sync_detail.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        notes.push(detail.to_string());
    } else {
        match state.sync_badge.as_str() {
            "syncing" => notes.push("文件同步中".to_string()),
            "conflict" => notes.push("文件同步存在冲突".to_string()),
            "error" => notes.push("文件同步异常".to_string()),
            _ => {}
        }
    }
    if state.keep_awake {
        notes.push("防休眠已开启".to_string());
    }
    if notes.is_empty() {
        "Doraemon 工具箱".to_string()
    } else {
        format!("Doraemon — {}", notes.join(" · "))
    }
}

/// Anchor popover horizontally centered under the tray icon and clamped to the monitor bounds.
/// On bottom-taskbar desktops (Windows/Linux), flips above the icon when space below is insufficient.
#[allow(clippy::too_many_arguments)]
pub fn compute_menubar_popover_position(
    icon_x: f64,
    icon_y: f64,
    icon_w: f64,
    icon_h: f64,
    win_w: f64,
    win_h: f64,
    mon_x: f64,
    mon_y: f64,
    mon_w: f64,
    mon_h: f64,
) -> (f64, f64) {
    const MARGIN: f64 = 8.0;
    const GAP: f64 = 6.0;
    let max_x = (mon_x + mon_w - win_w - MARGIN).max(mon_x + MARGIN);
    let x = (icon_x + icon_w / 2.0 - win_w / 2.0).clamp(mon_x + MARGIN, max_x);

    let below_y = icon_y + icon_h + GAP;
    let mon_bottom = mon_y + mon_h;
    let y = if below_y + win_h + MARGIN <= mon_bottom {
        below_y
    } else {
        let above_y = icon_y - win_h - GAP;
        if above_y >= mon_y + MARGIN {
            above_y
        } else {
            (mon_bottom - win_h - MARGIN).max(mon_y + MARGIN)
        }
    };
    (x.round(), y.round())
}

fn tray_icon_bytes(state: TrayVisualState, use_template: bool) -> &'static [u8] {
    match (state, use_template) {
        (TrayVisualState::Idle, true) => include_bytes!("../icons/tray-template.png"),
        (TrayVisualState::Idle, false) => include_bytes!("../icons/tray.png"),
        (TrayVisualState::Recording, true) => {
            include_bytes!("../icons/tray-states/recording-template.png")
        }
        (TrayVisualState::Recording, false) => {
            include_bytes!("../icons/tray-states/recording-color.png")
        }
        (TrayVisualState::SyncError, true) => {
            include_bytes!("../icons/tray-states/sync-error-template.png")
        }
        (TrayVisualState::SyncError, false) => {
            include_bytes!("../icons/tray-states/sync-error-color.png")
        }
        (TrayVisualState::SyncConflict, true) => {
            include_bytes!("../icons/tray-states/sync-conflict-template.png")
        }
        (TrayVisualState::SyncConflict, false) => {
            include_bytes!("../icons/tray-states/sync-conflict-color.png")
        }
        (TrayVisualState::Pomodoro, true) => {
            include_bytes!("../icons/tray-states/pomodoro-template.png")
        }
        (TrayVisualState::Pomodoro, false) => {
            include_bytes!("../icons/tray-states/pomodoro-color.png")
        }
        (TrayVisualState::Syncing, true) => {
            include_bytes!("../icons/tray-states/syncing-template.png")
        }
        (TrayVisualState::Syncing, false) => {
            include_bytes!("../icons/tray-states/syncing-color.png")
        }
        (TrayVisualState::KeepAwake, true) => {
            include_bytes!("../icons/tray-states/keep-awake-template.png")
        }
        (TrayVisualState::KeepAwake, false) => {
            include_bytes!("../icons/tray-states/keep-awake-color.png")
        }
    }
}

/// Overlay a crisp static uniform-color micro-dot at the bottom-right corner when 2+ states run.
fn overlay_multi_state_dot(bytes: &[u8], use_template: bool) -> Result<Image<'static>, String> {
    let mut rgba = image::load_from_memory(bytes)
        .map_err(|e| format!("Failed to decode tray icon: {e}"))?
        .to_rgba8();
    let (w, h) = rgba.dimensions();
    let (cx, cy, halo_r, dot_r) = if use_template {
        (37.0_f32, 36.2_f32, 5.2_f32, 3.1_f32)
    } else {
        (32.5_f32, 32.5_f32, 4.7_f32, 2.9_f32)
    };

    for y in 0..h {
        for x in 0..w {
            let dx = x as f32 + 0.5 - cx;
            let dy = y as f32 + 0.5 - cy;
            let dist = (dx * dx + dy * dy).sqrt();
            if dist > halo_r + 1.0 {
                continue;
            }
            let px = rgba.get_pixel_mut(x, y);
            let halo_cov = (halo_r + 0.5 - dist).clamp(0.0, 1.0);
            let dot_cov = (dot_r + 0.5 - dist).clamp(0.0, 1.0);

            if use_template {
                // Knock out underlying pixels in the halo ring, then draw uniform monochrome dot.
                let knocked_alpha = (px[3] as f32 * (1.0 - halo_cov)).round();
                let final_alpha = knocked_alpha.max(dot_cov * 255.0).clamp(0.0, 255.0) as u8;
                *px = image::Rgba([0, 0, 0, final_alpha]);
            } else {
                // Blend uniform Doraemon cobalt halo + crisp white dot inside the blue squircle.
                let blend = |dst: u8, src: u8, t: f32| -> u8 {
                    (dst as f32 * (1.0 - t) + src as f32 * t).round().clamp(0.0, 255.0) as u8
                };
                if halo_cov > 0.0 {
                    px[0] = blend(px[0], 0x1C, halo_cov);
                    px[1] = blend(px[1], 0x4D, halo_cov);
                    px[2] = blend(px[2], 0xB1, halo_cov);
                    px[3] = px[3].max((halo_cov * 255.0).round() as u8);
                }
                if dot_cov > 0.0 {
                    px[0] = blend(px[0], 0xFF, dot_cov);
                    px[1] = blend(px[1], 0xFF, dot_cov);
                    px[2] = blend(px[2], 0xFF, dot_cov);
                    px[3] = px[3].max((dot_cov * 255.0).round() as u8);
                }
            }
        }
    }

    Ok(Image::new_owned(rgba.into_raw(), w, h))
}

fn load_tray_image(
    state: TrayVisualState,
    icon_style: &str,
    multi_dot: bool,
) -> Result<(Image<'static>, bool), String> {
    #[cfg(target_os = "macos")]
    let use_template = icon_style != "color";
    #[cfg(not(target_os = "macos"))]
    let use_template = {
        let _ = icon_style;
        false
    };

    let bytes = tray_icon_bytes(state, use_template);
    let img = if multi_dot && state != TrayVisualState::Idle {
        overlay_multi_state_dot(bytes, use_template)?
    } else {
        Image::from_bytes(bytes).map_err(|e| format!("Failed to load tray icon: {e}"))?
    };
    Ok((img, use_template))
}

pub fn setup_tray(app: &AppHandle, cfg: &MenubarConfig) -> Result<(), String> {
    let show = MenuItem::with_id(app, "show", "打开 Doraemon 主窗口", true, None::<&str>)
        .map_err(|e| e.to_string())?;
    let popover = MenuItem::with_id(app, "popover", "打开菜单栏快捷面板", true, None::<&str>)
        .map_err(|e| e.to_string())?;
    #[cfg(target_os = "macos")]
    let toggle_hidden_icons = MenuItem::with_id(
        app,
        "toggle_hidden_icons",
        "展开 / 收起其他菜单栏图标",
        true,
        None::<&str>,
    )
    .map_err(|e| e.to_string())?;
    let sep1 = PredefinedMenuItem::separator(app).map_err(|e| e.to_string())?;
    let sync_now = MenuItem::with_id(app, "sync_now", "立即同步全部文件夹", true, None::<&str>)
        .map_err(|e| e.to_string())?;
    let open_sync = MenuItem::with_id(app, "open_sync", "Tailscale 文件同步", true, None::<&str>)
        .map_err(|e| e.to_string())?;
    let vpn_open = MenuItem::with_id(app, "vpn_open", "打开 VPN 管理", true, None::<&str>)
        .map_err(|e| e.to_string())?;
    let vpn_connect_all = MenuItem::with_id(app, "vpn_connect_all", "连接全部", true, None::<&str>)
        .map_err(|e| e.to_string())?;
    let vpn_disconnect_all =
        MenuItem::with_id(app, "vpn_disconnect_all", "断开全部", true, None::<&str>)
            .map_err(|e| e.to_string())?;
    let vpn_submenu = Submenu::with_items(
        app,
        "VPN 网络",
        true,
        &[&vpn_open, &vpn_connect_all, &vpn_disconnect_all],
    )
    .map_err(|e| e.to_string())?;
    let sep2 = PredefinedMenuItem::separator(app).map_err(|e| e.to_string())?;
    let palette = MenuItem::with_id(app, "palette", "命令面板", true, None::<&str>)
        .map_err(|e| e.to_string())?;
    let clipboard_popup =
        MenuItem::with_id(app, "clipboard_popup", "剪贴板浮窗", true, None::<&str>)
            .map_err(|e| e.to_string())?;
    let ai_analyze = MenuItem::with_id(app, "ai_analyze", "AI 划词分析", true, None::<&str>)
        .map_err(|e| e.to_string())?;
    let screenshot = MenuItem::with_id(app, "screenshot", "快捷截图与标注", true, None::<&str>)
        .map_err(|e| e.to_string())?;
    let color = MenuItem::with_id(app, "color", "屏幕取色器", true, None::<&str>)
        .map_err(|e| e.to_string())?;
    let ocr = MenuItem::with_id(app, "ocr", "截图 OCR 识别", true, None::<&str>)
        .map_err(|e| e.to_string())?;
    let pin = MenuItem::with_id(app, "pin", "贴图当前剪贴板图片", true, None::<&str>)
        .map_err(|e| e.to_string())?;
    let sep3 = PredefinedMenuItem::separator(app).map_err(|e| e.to_string())?;
    let note = MenuItem::with_id(app, "note", "悬浮便签", true, None::<&str>)
        .map_err(|e| e.to_string())?;
    let keep_awake = MenuItem::with_id(app, "keep_awake", "切换防休眠", true, None::<&str>)
        .map_err(|e| e.to_string())?;
    let sep4 = PredefinedMenuItem::separator(app).map_err(|e| e.to_string())?;
    let settings = MenuItem::with_id(app, "settings", "偏好设置", true, None::<&str>)
        .map_err(|e| e.to_string())?;
    let quit = MenuItem::with_id(app, "quit", "退出 Doraemon", true, None::<&str>)
        .map_err(|e| e.to_string())?;

    let menu = Menu::with_items(
        app,
        &[
            &show,
            &popover,
            #[cfg(target_os = "macos")]
            &toggle_hidden_icons,
            &sep1,
            &sync_now,
            &open_sync,
            &vpn_submenu,
            &sep2,
            &palette,
            &clipboard_popup,
            &ai_analyze,
            &screenshot,
            &color,
            &ocr,
            &pin,
            &sep3,
            &note,
            &keep_awake,
            &sep4,
            &settings,
            &quit,
        ],
    )
    .map_err(|e| e.to_string())?;

    let initial_snapshot = app
        .state::<AppState>()
        .tray_status
        .lock()
        .map(|s| s.clone())
        .unwrap_or_default();
    let initial_visual = resolve_tray_visual(&initial_snapshot, cfg);
    let (icon, is_template) =
        load_tray_image(initial_visual.state, &cfg.icon_style, initial_visual.multi_dot)?;
    let show_menu_on_left = cfg.left_click_action == "menu";

    let initial_tooltip = format_tray_tooltip(&initial_snapshot);
    let mut builder = TrayIconBuilder::with_id(TRAY_ID)
        .tooltip(&initial_tooltip)
        .menu(&menu)
        .show_menu_on_left_click(show_menu_on_left);

    #[cfg(target_os = "macos")]
    {
        builder = if is_template {
            builder.icon_templated(icon)
        } else {
            builder.icon(icon)
        };
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = is_template;
        builder = builder.icon(icon);
    }

    let tray = builder
        .on_menu_event(|app, event| {
            let id = event.id.as_ref();
            match id {
                "show" => {
                    let _ = commands::system::show_main_window_internal(app, None);
                }
                "popover" => {
                    let handle = app.clone();
                    let rect = app.tray_by_id(TRAY_ID).and_then(|t| t.rect().ok().flatten());
                    tauri::async_runtime::spawn_blocking(move || {
                        let _ = commands::system::toggle_menubar_window_internal(&handle, rect);
                    });
                }
                "toggle_hidden_icons" => {
                    let handle = app.clone();
                    std::thread::spawn(move || {
                        let _ = toggle_hidden_bar(&handle);
                    });
                }
                "sync_now" => {
                    commands::sync::trigger_sync_all_background(app.clone());
                }
                "open_sync" => {
                    let _ = commands::system::show_main_window_internal(
                        app,
                        Some("file-sync".to_string()),
                    );
                }
                "vpn_open" => {
                    let _ = commands::system::show_main_window_internal(
                        app,
                        Some("vpn".to_string()),
                    );
                }
                "vpn_connect_all" => {
                    let handle = app.clone();
                    tauri::async_runtime::spawn(async move {
                        let state = handle.state::<AppState>();
                        let errors = state
                            .vpn_runtime
                            .start_all_vpns(&handle, &state.db, false, false)
                            .await;
                        if !errors.is_empty() {
                            eprintln!("[doraemon][vpn] connectAll errors: {}", errors.join("; "));
                        }
                    });
                }
                "vpn_disconnect_all" => {
                    let handle = app.clone();
                    tauri::async_runtime::spawn(async move {
                        let state = handle.state::<AppState>();
                        state.vpn_runtime.stop_all_vpns(&handle, &state.db).await;
                    });
                }
                "palette" => {
                    let handle = app.clone();
                    tauri::async_runtime::spawn_blocking(move || {
                        let _ = commands::system::toggle_palette_window_internal(&handle);
                    });
                }
                "clipboard_popup" => {
                    let handle = app.clone();
                    tauri::async_runtime::spawn_blocking(move || {
                        let _ = commands::system::toggle_clipboard_window_internal(&handle);
                    });
                }
                "ai_analyze" => {
                    let handle = app.clone();
                    std::thread::spawn(move || {
                        let _ = commands::ai::trigger_ai_selection_shortcut_internal(&handle);
                    });
                }
                "screenshot" => {
                    let handle = app.clone();
                    tauri::async_runtime::spawn(async move {
                        let _ =
                            commands::system::open_capture_window_internal(&handle, "screenshot")
                                .await;
                    });
                }
                "color" => {
                    let handle = app.clone();
                    tauri::async_runtime::spawn(async move {
                        let _ =
                            commands::system::open_capture_window_internal(&handle, "color").await;
                    });
                }
                "ocr" => {
                    let handle = app.clone();
                    tauri::async_runtime::spawn(async move {
                        let _ =
                            commands::system::open_capture_window_internal(&handle, "ocr").await;
                    });
                }
                "pin" => {
                    let _ = app.emit("doraemon://trigger-action", "pin-clipboard");
                    let _ =
                        commands::system::show_main_window_internal(app, Some("pin".to_string()));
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
                rect,
                ..
            } = event
            {
                let app = tray.app_handle();
                let action = app
                    .state::<AppState>()
                    .db
                    .load_settings()
                    .menubar
                    .left_click_action;
                match action.as_str() {
                    "menu" => {} // Handled natively by show_menu_on_left_click(true)
                    "main" => {
                        let _ = commands::system::show_main_window_internal(app, None);
                    }
                    _ => {
                        let handle = app.clone();
                        let anchor: Option<Rect> = Some(rect);
                        tauri::async_runtime::spawn_blocking(move || {
                            let _ =
                                commands::system::toggle_menubar_window_internal(&handle, anchor);
                        });
                    }
                }
            }
        })
        .build(app)
        .map_err(|e| e.to_string())?;

    if let Ok(mut guard) = LAST_TRAY_VISUAL.get_or_init(|| Mutex::new(None)).lock() {
        *guard = Some(AppliedTrayVisual {
            state: initial_visual.state,
            is_template,
            multi_dot: initial_visual.multi_dot,
            title: initial_visual.title.clone(),
            tooltip: initial_tooltip,
        });
    }
    #[cfg(target_os = "macos")]
    if cfg.enabled {
        let _ = tray.set_title(initial_visual.title.as_deref());
    }
    let _ = tray.set_visible(cfg.enabled);
    #[cfg(target_os = "macos")]
    {
        macos_fullscreen_policy::install(app);
        hidden_bar::init(app, cfg);
    }
    sync_macos_activation_policy(app, cfg);
    Ok(())
}

pub fn apply_menubar_config(app: &AppHandle, cfg: &MenubarConfig) {
    if let Some(tray) = app.tray_by_id(TRAY_ID) {
        if !cfg.enabled {
            #[cfg(target_os = "macos")]
            let _ = tray.set_title(None::<&str>);
            let _ = tray.set_visible(false);
            if let Ok(mut guard) = LAST_TRAY_VISUAL.get_or_init(|| Mutex::new(None)).lock() {
                *guard = None;
            }
        } else {
            let _ = tray.set_show_menu_on_left_click(cfg.left_click_action == "menu");
            let _ = tray.set_visible(true);
        }
    }
    if !cfg.enabled {
        commands::system::destroy_auxiliary_window_now(app, "menubar");
    } else {
        refresh_tray_title_with_cfg_inner(app, cfg, true);
    }
    if !cfg.hidden_bar_enabled || cfg.hidden_bar_mode == "inline" {
        hide_ibar_window_internal(app);
        commands::system::destroy_auxiliary_window_now(app, "ibar");
    }
    #[cfg(target_os = "macos")]
    {
        hidden_bar::apply(cfg);
        if !crate::window_reveal::has_any_active_transient_popup(app) {
            FULLSCREEN_ACCESSORY_OVERRIDE.store(false, Ordering::SeqCst);
            FULLSCREEN_RELEASE_GEN.fetch_add(1, Ordering::SeqCst);
        }
    }
    sync_macos_activation_policy(app, cfg);
}

#[cfg(any(target_os = "macos", test))]
fn resolve_macos_activation_policy_code(
    cfg: &MenubarConfig,
    main_visible: bool,
    fullscreen_override: bool,
) -> u8 {
    if fullscreen_override {
        return ACTIVATION_POLICY_ACCESSORY;
    }
    // Never hide both the menu bar icon and the Dock icon at the same time.
    if !cfg.enabled || !cfg.hide_dock_icon || (main_visible && cfg.show_dock_when_main_open) {
        ACTIVATION_POLICY_REGULAR
    } else {
        ACTIVATION_POLICY_ACCESSORY
    }
}

/// Read-only fullscreen Space probe (never mutates `NSApp` activation policy).
/// Safe to execute concurrently with screen capture on a worker thread.
pub fn detect_macos_fullscreen_overlay(
    anchor: Option<(f64, f64)>,
    check_all_displays: bool,
) -> bool {
    #[cfg(target_os = "macos")]
    {
        macos_fullscreen_policy::detect_fullscreen(anchor, check_all_displays)
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (anchor, check_all_displays);
        false
    }
}

/// Apply the result of `detect_macos_fullscreen_overlay` after capture completes and generation is
/// verified. Must be called only when the capture session is still current.
pub fn apply_macos_fullscreen_overlay_result(app: &AppHandle, is_fullscreen: bool) {
    #[cfg(target_os = "macos")]
    {
        if is_fullscreen {
            if FULLSCREEN_ACCESSORY_OVERRIDE.load(Ordering::SeqCst) {
                FULLSCREEN_RELEASE_GEN.fetch_add(1, Ordering::SeqCst);
            }
            macos_fullscreen_policy::force_accessory_override();
        } else if FULLSCREEN_ACCESSORY_OVERRIDE.load(Ordering::SeqCst) {
            schedule_macos_fullscreen_overlay_release_check(app, 450);
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (app, is_fullscreen);
    }
}

/// Before creating or showing a floating popup on macOS, temporarily switch `NSApp` to
/// `Accessory` if the target display or frontmost app is in fullscreen, so WindowServer allows
/// the popup `NSWindow` to appear directly over the fullscreen Space without switching Spaces.
pub fn prepare_macos_fullscreen_overlay(
    app: &AppHandle,
    anchor: Option<(f64, f64)>,
    check_all_displays: bool,
) -> bool {
    #[cfg(target_os = "macos")]
    {
        if FULLSCREEN_ACCESSORY_OVERRIDE.load(Ordering::SeqCst) {
            FULLSCREEN_RELEASE_GEN.fetch_add(1, Ordering::SeqCst);
        }
        let is_fs = macos_fullscreen_policy::ensure_accessory(anchor, check_all_displays);
        if !is_fs && FULLSCREEN_ACCESSORY_OVERRIDE.load(Ordering::SeqCst) {
            schedule_macos_fullscreen_overlay_release_check(app, 450);
        }
        is_fs
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (app, anchor, check_all_displays);
        false
    }
}

/// Immediately release any temporary fullscreen `Accessory` override and restore the user's
/// configured Dock activation policy (used when explicitly bringing `main` window to front).
pub fn clear_macos_fullscreen_overlay_now(app: &AppHandle) {
    #[cfg(target_os = "macos")]
    {
        FULLSCREEN_RELEASE_GEN.fetch_add(1, Ordering::SeqCst);
        FULLSCREEN_ACCESSORY_OVERRIDE.store(false, Ordering::SeqCst);
        let cfg = app.state::<AppState>().db.load_settings().menubar;
        sync_macos_activation_policy(app, &cfg);
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = app;
    }
}

/// After a floating popup hides or the active Space/app changes, check once the transition settles
/// whether it is safe to release the temporary fullscreen `Accessory` override back to `Regular`.
/// Keeps checking periodically (only while the override is active) so exiting borderless fullscreen
/// — which emits no macOS Space or app-activation notification — still restores the Dock icon.
pub fn schedule_macos_fullscreen_overlay_release_check(app: &AppHandle, delay_ms: u64) {
    #[cfg(target_os = "macos")]
    {
        if !FULLSCREEN_ACCESSORY_OVERRIDE.load(Ordering::SeqCst) {
            return;
        }
        let gen = FULLSCREEN_RELEASE_GEN.fetch_add(1, Ordering::SeqCst) + 1;
        let app_clone = app.clone();
        tauri::async_runtime::spawn(async move {
            let mut wait_ms = delay_ms;
            loop {
                tokio::time::sleep(std::time::Duration::from_millis(wait_ms)).await;
                if FULLSCREEN_RELEASE_GEN.load(Ordering::SeqCst) != gen
                    || !FULLSCREEN_ACCESSORY_OVERRIDE.load(Ordering::SeqCst)
                {
                    return;
                }
                if crate::window_reveal::has_any_active_transient_popup(&app_clone) {
                    wait_ms = 2000;
                    continue;
                }
                let still_fullscreen = tokio::task::spawn_blocking(
                    macos_fullscreen_policy::is_frontmost_fullscreen,
                )
                .await
                .unwrap_or(false);
                if still_fullscreen {
                    wait_ms = 2000;
                    continue;
                }
                if FULLSCREEN_RELEASE_GEN.load(Ordering::SeqCst) != gen
                    || !FULLSCREEN_ACCESSORY_OVERRIDE.load(Ordering::SeqCst)
                    || crate::window_reveal::has_any_active_transient_popup(&app_clone)
                {
                    return;
                }
                FULLSCREEN_ACCESSORY_OVERRIDE.store(false, Ordering::SeqCst);
                let cfg = app_clone.state::<AppState>().db.load_settings().menubar;
                sync_macos_activation_policy(&app_clone, &cfg);
                return;
            }
        });
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (app, delay_ms);
    }
}

pub fn sync_macos_activation_policy(app: &AppHandle, _cfg: &MenubarConfig) {
    #[cfg(target_os = "macos")]
    {
        let gen = ACTIVATION_POLICY_GEN.fetch_add(1, Ordering::SeqCst) + 1;
        let app_clone = app.clone();
        // Resolve live settings, main visibility, and fullscreen override strictly on the AppKit
        // main thread so `LAST_ACTIVATION_POLICY` and actual `NSApp.activationPolicy` never diverge
        // under concurrent settings saves, focus events, or release checks.
        let apply_on_main = move || {
            if ACTIVATION_POLICY_GEN.load(Ordering::SeqCst) != gen {
                return;
            }
            let latest_cfg = app_clone.state::<AppState>().db.load_settings().menubar;
            let main_visible = app_clone
                .get_webview_window("main")
                .and_then(|w| w.is_visible().ok())
                .unwrap_or(false);
            let code = resolve_macos_activation_policy_code(
                &latest_cfg,
                main_visible,
                FULLSCREEN_ACCESSORY_OVERRIDE.load(Ordering::SeqCst),
            );
            if LAST_ACTIVATION_POLICY.load(Ordering::SeqCst) == code {
                return;
            }
            let policy = if code == ACTIVATION_POLICY_REGULAR {
                tauri::ActivationPolicy::Regular
            } else {
                tauri::ActivationPolicy::Accessory
            };
            if app_clone.set_activation_policy(policy).is_ok() {
                LAST_ACTIVATION_POLICY.store(code, Ordering::SeqCst);
            }
        };
        if crate::window_reveal::is_main_thread() {
            apply_on_main();
        } else {
            let _ = app.run_on_main_thread(apply_on_main);
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (app, _cfg);
    }
}

pub fn refresh_tray_title(app: &AppHandle) {
    let cfg = app.state::<AppState>().db.load_settings().menubar;
    refresh_tray_title_with_cfg_inner(app, &cfg, false);
}

fn refresh_tray_title_with_cfg_inner(app: &AppHandle, cfg: &MenubarConfig, force_icon: bool) {
    if !cfg.enabled {
        return;
    }
    let snapshot = app
        .state::<AppState>()
        .tray_status
        .lock()
        .map(|s| s.clone())
        .unwrap_or_default();
    let visual = resolve_tray_visual(&snapshot, cfg);
    let tooltip = format_tray_tooltip(&snapshot);

    #[cfg(target_os = "macos")]
    let target_is_template = cfg.icon_style != "color";
    #[cfg(not(target_os = "macos"))]
    let target_is_template = false;

    let Some(tray) = app.tray_by_id(TRAY_ID) else {
        return;
    };

    let (need_icon, need_title, need_tooltip) = {
        let guard = LAST_TRAY_VISUAL
            .get_or_init(|| Mutex::new(None))
            .lock()
            .ok();
        match guard.as_deref().and_then(|o| o.as_ref()) {
            Some(prev) => (
                force_icon
                    || prev.state != visual.state
                    || prev.is_template != target_is_template
                    || prev.multi_dot != visual.multi_dot,
                force_icon || prev.title != visual.title,
                force_icon || prev.tooltip != tooltip,
            ),
            None => (true, true, true),
        }
    };

    if !need_icon && !need_title && !need_tooltip {
        return;
    }

    if need_icon {
        if let Ok((img, is_template)) =
            load_tray_image(visual.state, &cfg.icon_style, visual.multi_dot)
        {
            #[cfg(target_os = "macos")]
            {
                if is_template {
                    let _ = tray.set_icon_templated(Some(img));
                } else {
                    let _ = tray.set_icon(Some(img));
                }
            }
            #[cfg(not(target_os = "macos"))]
            {
                let _ = is_template;
                let _ = tray.set_icon(Some(img));
            }
        }
    }

    if need_title {
        #[cfg(target_os = "macos")]
        {
            let _ = tray.set_title(visual.title.as_deref());
        }
    }

    if need_tooltip {
        let _ = tray.set_tooltip(Some(&tooltip));
    }

    if let Ok(mut guard) = LAST_TRAY_VISUAL.get_or_init(|| Mutex::new(None)).lock() {
        *guard = Some(AppliedTrayVisual {
            state: visual.state,
            is_template: target_is_template,
            multi_dot: visual.multi_dot,
            title: visual.title,
            tooltip,
        });
    }
}

pub fn set_pomodoro_title(app: &AppHandle, title: Option<String>) {
    let cleaned = title.filter(|t| !t.trim().is_empty());
    if let Ok(mut s) = app.state::<AppState>().tray_status.lock() {
        s.pomodoro = cleaned.clone();
    }
    refresh_tray_title(app);
    let _ = app.emit("doraemon://pomodoro-tray-changed", cleaned);
}

pub fn set_keep_awake_badge(app: &AppHandle, active: bool) {
    if let Ok(mut s) = app.state::<AppState>().tray_status.lock() {
        s.keep_awake = active;
    }
    refresh_tray_title(app);
}

pub fn set_recording_badge(app: &AppHandle, active: bool) {
    if let Ok(mut s) = app.state::<AppState>().tray_status.lock() {
        s.recording = active;
    }
    refresh_tray_title(app);
}

pub fn set_sync_badge(app: &AppHandle, badge: &str, detail: Option<String>) {
    if let Ok(mut s) = app.state::<AppState>().tray_status.lock() {
        s.sync_badge = badge.to_string();
        s.sync_detail = detail;
    }
    refresh_tray_title(app);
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolve_tray_visual_picks_single_highest_priority_icon() {
        let cfg = MenubarConfig::default();
        let all_active = TrayStatusState {
            pomodoro: Some("24:10".to_string()),
            keep_awake: true,
            recording: true,
            sync_badge: "syncing".to_string(),
            sync_detail: None,
        };
        let resolved = resolve_tray_visual(&all_active, &cfg);
        assert_eq!(resolved.state, TrayVisualState::Recording);
        assert_eq!(resolved.active_count, 4);
        assert!(resolved.multi_dot);
        // Never appends multi-token text like "REC 24:10 ↻ ☕".
        assert_eq!(resolved.title, None);

        // Fixed default icon mode ignores all statuses.
        let mut icon_only = cfg.clone();
        icon_only.title_mode = "icon_only".to_string();
        let fixed = resolve_tray_visual(&all_active, &icon_only);
        assert_eq!(fixed.state, TrayVisualState::Idle);
        assert!(!fixed.multi_dot);
        assert_eq!(fixed.title, None);

        // Idle returns default icon with no title or dot.
        let idle = TrayStatusState {
            sync_badge: "idle".to_string(),
            ..Default::default()
        };
        let idle_vis = resolve_tray_visual(&idle, &cfg);
        assert_eq!(idle_vis.state, TrayVisualState::Idle);
        assert!(!idle_vis.multi_dot);
        assert_eq!(idle_vis.title, None);

        // Priority ladder: SyncError > SyncConflict > Pomodoro > Syncing > KeepAwake.
        let sync_err = TrayStatusState {
            pomodoro: Some("24:10".to_string()),
            sync_badge: "error".to_string(),
            ..Default::default()
        };
        assert_eq!(resolve_tray_visual(&sync_err, &cfg).state, TrayVisualState::SyncError);

        let sync_conflict = TrayStatusState {
            pomodoro: Some("24:10".to_string()),
            sync_badge: "conflict".to_string(),
            ..Default::default()
        };
        assert_eq!(
            resolve_tray_visual(&sync_conflict, &cfg).state,
            TrayVisualState::SyncConflict
        );

        let pomo_and_syncing = TrayStatusState {
            pomodoro: Some("24:10".to_string()),
            sync_badge: "syncing".to_string(),
            ..Default::default()
        };
        let pomo_vis = resolve_tray_visual(&pomo_and_syncing, &cfg);
        assert_eq!(pomo_vis.state, TrayVisualState::Pomodoro);
        assert_eq!(pomo_vis.title, None);

        // Optional Pomodoro countdown digits only show when Pomodoro is the winning state.
        let mut with_pomo_digits = cfg.clone();
        with_pomo_digits.title_show_pomodoro_text = true;
        assert_eq!(
            resolve_tray_visual(&pomo_and_syncing, &with_pomo_digits).title.as_deref(),
            Some("24:10")
        );
        assert_eq!(
            resolve_tray_visual(&all_active, &with_pomo_digits).title,
            None
        );

        // Disabling multi_dot suppresses the corner indicator.
        let mut no_dot = cfg.clone();
        no_dot.status_show_multi_dot = false;
        assert!(!resolve_tray_visual(&all_active, &no_dot).multi_dot);

        // Single KeepAwake state switches to KeepAwake without multi_dot.
        let awake_only = TrayStatusState {
            keep_awake: true,
            ..Default::default()
        };
        let awake_vis = resolve_tray_visual(&awake_only, &cfg);
        assert_eq!(awake_vis.state, TrayVisualState::KeepAwake);
        assert!(!awake_vis.multi_dot);
        assert_eq!(awake_vis.title, None);
    }

    #[test]
    fn all_static_tray_state_icons_load_cleanly() {
        let states = [
            TrayVisualState::Idle,
            TrayVisualState::Recording,
            TrayVisualState::SyncError,
            TrayVisualState::SyncConflict,
            TrayVisualState::Pomodoro,
            TrayVisualState::Syncing,
            TrayVisualState::KeepAwake,
        ];
        for st in states {
            for style in ["template", "color"] {
                for multi_dot in [false, true] {
                    let (img, _) = load_tray_image(st, style, multi_dot)
                        .expect("tray state icon should decode cleanly");
                    assert_eq!((img.width(), img.height()), (44, 44));
                }
            }
        }
    }

    #[test]
    fn popover_position_clamps_right_edge_and_negative_monitor() {
        // Right edge overflow on primary 1440x900 macOS screen
        let (x, y) = compute_menubar_popover_position(
            1400.0, 0.0, 28.0, 24.0, 348.0, 480.0, 0.0, 0.0, 1440.0, 900.0,
        );
        assert_eq!(x, 1440.0 - 348.0 - 8.0);
        assert_eq!(y, 30.0);

        // Secondary monitor to the left (-1920..0)
        let (x2, y2) = compute_menubar_popover_position(
            -1910.0, 0.0, 24.0, 24.0, 348.0, 480.0, -1920.0, 0.0, 1920.0, 1080.0,
        );
        assert_eq!(x2, -1912.0);
        assert_eq!(y2, 30.0);

        // Bottom taskbar flips upward
        let (_, y3) = compute_menubar_popover_position(
            1200.0, 860.0, 24.0, 40.0, 348.0, 480.0, 0.0, 0.0, 1440.0, 900.0,
        );
        assert_eq!(y3, 860.0 - 480.0 - 6.0);
    }

    #[test]
    fn ibar_subbar_bounds_size_dynamically_and_clamp() {
        let (x_empty, y_empty, w_empty, h_empty) =
            compute_ibar_subbar_bounds(1180.0, 0.0, 22.0, 26.0, 0, false, 0.0, 0.0, 1440.0, 900.0);
        assert_eq!((w_empty, h_empty), (326.0, 58.0));
        assert_eq!(y_empty, 30.0);
        assert!(x_empty >= 12.0 && x_empty + w_empty <= 1440.0 - 12.0);

        let (_, _, w_std, _) =
            compute_ibar_subbar_bounds(1180.0, 0.0, 22.0, 26.0, 6, false, 0.0, 0.0, 1440.0, 900.0);
        let (_, _, w_cmp, _) =
            compute_ibar_subbar_bounds(1180.0, 0.0, 22.0, 26.0, 6, true, 0.0, 0.0, 1440.0, 900.0);
        assert!(w_cmp < w_std);

        // Far-left trigger clamps cleanly inside left margin
        let (x_left, _, w_left, _) =
            compute_ibar_subbar_bounds(20.0, 0.0, 22.0, 26.0, 5, false, 0.0, 0.0, 1440.0, 900.0);
        assert_eq!(x_left, 12.0);
        assert!(x_left + w_left <= 1440.0 - 12.0);
    }

    #[test]
    fn activation_policy_code_respects_fullscreen_override_and_dock_settings() {
        let mut cfg = MenubarConfig::default();
        // Default: dock icon shown -> Regular when not in fullscreen override
        assert_eq!(
            resolve_macos_activation_policy_code(&cfg, false, false),
            ACTIVATION_POLICY_REGULAR
        );
        assert_eq!(
            resolve_macos_activation_policy_code(&cfg, true, false),
            ACTIVATION_POLICY_REGULAR
        );
        // Fullscreen overlay override always enforces Accessory regardless of dock/main state
        assert_eq!(
            resolve_macos_activation_policy_code(&cfg, false, true),
            ACTIVATION_POLICY_ACCESSORY
        );
        assert_eq!(
            resolve_macos_activation_policy_code(&cfg, true, true),
            ACTIVATION_POLICY_ACCESSORY
        );

        // Pure menubar mode with temporary Dock icon when main opens
        cfg.hide_dock_icon = true;
        cfg.show_dock_when_main_open = true;
        assert_eq!(
            resolve_macos_activation_policy_code(&cfg, false, false),
            ACTIVATION_POLICY_ACCESSORY
        );
        assert_eq!(
            resolve_macos_activation_policy_code(&cfg, true, false),
            ACTIVATION_POLICY_REGULAR
        );
        assert_eq!(
            resolve_macos_activation_policy_code(&cfg, true, true),
            ACTIVATION_POLICY_ACCESSORY
        );
    }
}
