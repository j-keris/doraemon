use std::collections::{HashMap, HashSet};
use std::sync::{Mutex, OnceLock};
use std::time::Duration;
use tauri::{AppHandle, Manager, WebviewWindow};

/// Injected at document start for every transparent secondary window so `html, body, #root`
/// never paint an opaque `--bg-app` background before `main.tsx` executes.
/// Fast-paths synchronously on macOS WKWebView and falls back to a one-shot `MutationObserver`
/// when `document.documentElement` is not yet created (e.g. Windows WebView2 `DocumentCreated`).
pub const TRANSPARENT_INIT_SCRIPT: &str = "(function(){var a=function(){if(document.documentElement){document.documentElement.classList.add('window-transparent');return true;}return false;};if(!a()){var o=new MutationObserver(function(){if(a())o.disconnect();});o.observe(document,{childList:true});}})();";

pub const DEFAULT_REVEAL_FALLBACK_MS: u64 = 500;

/// macOS `NSWindowLevel` / `NSWindowCollectionBehavior` presets for transparent floating windows.
#[derive(Debug, Clone, Copy)]
pub struct TransparentWindowStyle {
    #[allow(dead_code)]
    pub mac_level: isize,
    #[allow(dead_code)]
    pub mac_collection_behavior: usize,
    pub all_workspaces: bool,
    pub activate: bool,
}

impl TransparentWindowStyle {
    /// NSPopUpMenuWindowLevel (101) — floats over normal & fullscreen apps (clipboard, palette).
    pub const POPUP_ACTIVE: Self = Self {
        mac_level: 101,
        // CanJoinAllSpaces (1<<0) | Stationary (1<<4) | IgnoresCycle (1<<6) | FullScreenAuxiliary (1<<8)
        mac_collection_behavior: (1 << 0) | (1 << 4) | (1 << 6) | (1 << 8),
        all_workspaces: true,
        activate: true,
    };

    /// NSPopUpMenuWindowLevel (101) without stealing app activation (ai-popup bar, ibar).
    pub const POPUP_INACTIVE: Self = Self {
        mac_level: 101,
        // CanJoinAllSpaces (1<<0) | Stationary (1<<4) | IgnoresCycle (1<<6) | FullScreenAuxiliary (1<<8)
        mac_collection_behavior: (1 << 0) | (1 << 4) | (1 << 6) | (1 << 8),
        all_workspaces: true,
        activate: false,
    };

    /// NSStatusWindowLevel (25) — tray popover that joins all Spaces including fullscreen (menubar).
    pub const MENUBAR_POPOVER: Self = Self {
        mac_level: 25,
        // CanJoinAllSpaces (1<<0) | Stationary (1<<4) | IgnoresCycle (1<<6) | FullScreenAuxiliary (1<<8)
        // (Avoids mutually exclusive Transient | Stationary bits in AppKit.)
        mac_collection_behavior: (1 << 0) | (1 << 4) | (1 << 6) | (1 << 8),
        all_workspaces: true,
        activate: true,
    };

    /// NSFloatingWindowLevel (3) across Spaces including fullscreen (pin-*).
    pub const FLOATING_ALL_SPACES: Self = Self {
        mac_level: 3,
        // CanJoinAllSpaces (1<<0) | IgnoresCycle (1<<6) | FullScreenAuxiliary (1<<8)
        mac_collection_behavior: (1 << 0) | (1 << 6) | (1 << 8),
        all_workspaces: true,
        activate: true,
    };

    /// NSFloatingWindowLevel (3) keeping default Space affinity (note-*).
    pub const FLOATING_CURRENT_SPACE: Self = Self {
        mac_level: 3,
        mac_collection_behavior: 0,
        all_workspaces: false,
        activate: true,
    };
}

pub type WindowBounds = (f64, f64, f64, f64);

/// Callback invoked on the main thread when a pending reveal is claimed (either by frontend first
/// paint or by the safety fallback timer). `from_fallback` is true only when fired by the timer.
pub type RevealCallback = Box<dyn FnOnce(&AppHandle, &WebviewWindow, bool) + Send + 'static>;

#[cfg(target_os = "macos")]
extern "C" {
    fn doraemon_win_configure_transparent(
        ns_win_ptr: *mut std::ffi::c_void,
        level: isize,
        collection_behavior: usize,
        x: f64,
        y: f64,
        w: f64,
        h: f64,
    );
    fn doraemon_win_show_transparent(
        ns_win_ptr: *mut std::ffi::c_void,
        level: isize,
        collection_behavior: usize,
        x: f64,
        y: f64,
        w: f64,
        h: f64,
        activate: bool,
    );
    fn doraemon_win_hide_transparent(ns_win_ptr: *mut std::ffi::c_void);
    fn doraemon_win_is_on_active_space(ns_win_ptr: *mut std::ffi::c_void) -> bool;
    fn doraemon_is_main_thread() -> bool;
}

/// Returns `true` for transient popup / capture windows that actively guard fullscreen `Accessory`
/// policy and `main` focus suppression while open. Excludes long-lived `pin-*` windows so leaving a
/// pinned image on screen never permanently locks the Dock icon or `main` focusability.
pub fn is_transient_fullscreen_popup_label(label: &str) -> bool {
    matches!(label, "clipboard" | "palette" | "ai-popup" | "menubar" | "ibar" | "capture")
        || label.starts_with("capture-")
}

/// Returns `true` for all auxiliary floating windows that can overlay fullscreen Spaces.
#[allow(dead_code)]
pub fn is_fullscreen_overlay_label(label: &str) -> bool {
    is_transient_fullscreen_popup_label(label) || label.starts_with("pin-")
}

/// Returns `true` if any transient fullscreen-capable popup is currently visible or awaiting reveal.
pub fn has_any_active_transient_popup(app: &AppHandle) -> bool {
    if crate::commands::system::has_any_active_popup_state() {
        return true;
    }
    let any_pending = registry()
        .lock()
        .map(|reg| {
            reg.pending
                .keys()
                .any(|l| is_transient_fullscreen_popup_label(l))
        })
        .unwrap_or(false);
    if any_pending {
        return true;
    }
    app.webview_windows().iter().any(|(label, win)| {
        is_transient_fullscreen_popup_label(label) && win.is_visible().unwrap_or(false)
    })
}

/// Returns whether a window currently belongs to the active macOS Space (always `true` on non-macOS).
pub fn is_window_on_active_space(win: &WebviewWindow) -> bool {
    #[cfg(target_os = "macos")]
    {
        let query_on_main = |w: &WebviewWindow| -> bool {
            if let Ok(ns_win) = w.ns_window() {
                if !ns_win.is_null() {
                    return unsafe { doraemon_win_is_on_active_space(ns_win) };
                }
            }
            true
        };
        if unsafe { doraemon_is_main_thread() } {
            return query_on_main(win);
        }
        let win_main = win.clone();
        let (tx, rx) = std::sync::mpsc::sync_channel::<bool>(1);
        if win
            .run_on_main_thread(move || {
                let _ = tx.send(query_on_main(&win_main));
            })
            .is_ok()
        {
            rx.recv_timeout(Duration::from_millis(200)).unwrap_or(true)
        } else {
            true
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = win;
        true
    }
}

/// Returns `true` when executing on the AppKit main thread on macOS (always `false` on non-macOS).
pub fn is_main_thread() -> bool {
    #[cfg(target_os = "macos")]
    {
        unsafe { doraemon_is_main_thread() }
    }
    #[cfg(not(target_os = "macos"))]
    {
        false
    }
}

/// Advance the per-window visibility epoch when a window is explicitly ordered front outside
/// `show_transparent_window_on_main`, invalidating any stale queued hide closure.
pub fn mark_window_shown(label: &str) {
    if let Ok(mut reg) = registry().lock() {
        reg.bump_visibility_epoch(label);
    }
}

/// Hide a transparent floating window synchronously without AppKit animation and cancel any queued
/// show reinforce. Binds the queued hide to a visibility epoch so a delayed hide can never clobber
/// a newer show/reveal of the same window. Returns `true` if the hide completed synchronously.
pub fn hide_transparent_window(win: &WebviewWindow) -> bool {
    let label = win.label().to_string();
    let hide_epoch = registry()
        .lock()
        .map(|mut reg| reg.bump_visibility_epoch(&label))
        .unwrap_or(0);

    #[cfg(target_os = "macos")]
    {
        let hide_on_main = |w: &WebviewWindow, lbl: &str, expected_epoch: u64| {
            let still_current = registry()
                .lock()
                .map(|reg| reg.current_visibility_epoch(lbl) == expected_epoch)
                .unwrap_or(true);
            if !still_current {
                return;
            }
            if let Ok(ns_win) = w.ns_window() {
                if !ns_win.is_null() {
                    unsafe { doraemon_win_hide_transparent(ns_win) };
                    return;
                }
            }
            let _ = w.hide();
        };
        if is_main_thread() {
            hide_on_main(win, &label, hide_epoch);
            return true;
        }
        let win_main = win.clone();
        let label_main = label.clone();
        let (tx, rx) = std::sync::mpsc::sync_channel::<()>(1);
        if win
            .run_on_main_thread(move || {
                hide_on_main(&win_main, &label_main, hide_epoch);
                let _ = tx.send(());
            })
            .is_ok()
        {
            rx.recv_timeout(Duration::from_millis(1500)).is_ok()
        } else {
            let _ = win.hide();
            false
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = hide_epoch;
        win.hide().is_ok()
    }
}

/// Configure transparent native attributes on a hidden window (no-op on non-macOS).
pub fn configure_transparent_window(
    win: &WebviewWindow,
    style: TransparentWindowStyle,
    bounds: Option<WindowBounds>,
) {
    if style.all_workspaces {
        let _ = win.set_visible_on_all_workspaces(true);
    }
    #[cfg(target_os = "macos")]
    {
        let (x, y, w, h) = bounds.unwrap_or((0.0, 0.0, 0.0, 0.0));
        let win_main = win.clone();
        let _ = win.run_on_main_thread(move || {
            let Ok(ns_win) = win_main.ns_window() else {
                return;
            };
            if ns_win.is_null() {
                return;
            }
            unsafe {
                doraemon_win_configure_transparent(
                    ns_win,
                    style.mac_level,
                    style.mac_collection_behavior,
                    x,
                    y,
                    w,
                    h,
                );
            }
        });
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = bounds;
    }
}

/// Reveal (and optionally activate/focus) a transparent window on the main thread with native
/// transparent attributes applied atomically before ordering front.
/// Must be called on the main thread on macOS.
pub fn show_transparent_window_on_main(
    win: &WebviewWindow,
    style: TransparentWindowStyle,
    bounds: Option<WindowBounds>,
) {
    mark_window_shown(win.label());
    if style.all_workspaces {
        let _ = win.set_visible_on_all_workspaces(true);
    }
    #[cfg(target_os = "macos")]
    {
        let (x, y, w, h) = bounds.unwrap_or((0.0, 0.0, 0.0, 0.0));
        if let Ok(ns_win) = win.ns_window() {
            if !ns_win.is_null() {
                unsafe {
                    doraemon_win_show_transparent(
                        ns_win,
                        style.mac_level,
                        style.mac_collection_behavior,
                        x,
                        y,
                        w,
                        h,
                        style.activate,
                    );
                }
                return;
            }
        }
        let _ = win.show();
        if style.activate {
            let _ = win.set_focus();
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        if let Some((x, y, w, h)) = bounds {
            let _ = win.set_size(tauri::Size::Logical(tauri::LogicalSize::new(w, h)));
            let _ = win.set_position(tauri::Position::Logical(tauri::LogicalPosition::new(x, y)));
        }
        let _ = win.show();
        if style.activate {
            let _ = win.set_focus();
        }
    }
}

struct PendingReveal {
    token: u64,
    generation: u64,
    expected_seq: Option<u64>,
    on_reveal: RevealCallback,
}

#[derive(Default)]
struct RevealRegistry {
    next_token: u64,
    ready_labels: HashSet<String>,
    generations: HashMap<String, u64>,
    visibility_epochs: HashMap<String, u64>,
    pending: HashMap<String, PendingReveal>,
}

impl RevealRegistry {
    fn bump_generation(&mut self, label: &str) -> u64 {
        let entry = self.generations.entry(label.to_string()).or_insert(0);
        *entry = entry.wrapping_add(1).max(1);
        *entry
    }

    fn current_generation(&self, label: &str) -> u64 {
        self.generations.get(label).copied().unwrap_or(0)
    }

    fn bump_visibility_epoch(&mut self, label: &str) -> u64 {
        let entry = self.visibility_epochs.entry(label.to_string()).or_insert(0);
        *entry = entry.wrapping_add(1).max(1);
        *entry
    }

    fn current_visibility_epoch(&self, label: &str) -> u64 {
        self.visibility_epochs.get(label).copied().unwrap_or(0)
    }

    fn arm(
        &mut self,
        label: &str,
        expected_seq: Option<u64>,
        on_reveal: RevealCallback,
    ) -> u64 {
        self.next_token = self.next_token.wrapping_add(1).max(1);
        let token = self.next_token;
        let generation = self.bump_generation(label);
        self.bump_visibility_epoch(label);
        self.pending.insert(
            label.to_string(),
            PendingReveal {
                token,
                generation,
                expected_seq,
                on_reveal,
            },
        );
        token
    }

    fn cancel(&mut self, label: &str) -> bool {
        self.bump_generation(label);
        self.pending.remove(label).is_some()
    }

    fn mark_ready(&mut self, label: &str) {
        self.bump_generation(label);
        self.pending.remove(label);
        self.ready_labels.insert(label.to_string());
    }

    fn on_destroyed(&mut self, label: &str) {
        self.bump_generation(label);
        self.bump_visibility_epoch(label);
        self.pending.remove(label);
        self.ready_labels.remove(label);
    }

    fn claim_from_frontend(&mut self, label: &str, seq: Option<u64>) -> Option<PendingReveal> {
        // Reaching this IPC from a live window proves its webview has booted and committed a
        // transparent frame — even if the initial open was cancelled before first paint — so future
        // opens of one-shot windows (palette/menubar/note) won't stall waiting for the fallback timer.
        self.ready_labels.insert(label.to_string());
        let matches = match self.pending.get(label) {
            Some(entry) => match entry.expected_seq {
                Some(exp) => seq == Some(exp),
                None => true,
            },
            None => false,
        };
        if !matches {
            return None;
        }
        self.pending.remove(label)
    }

    fn claim_by_token(&mut self, label: &str, token: u64) -> Option<PendingReveal> {
        let matches = self
            .pending
            .get(label)
            .is_some_and(|entry| entry.token == token);
        if !matches {
            return None;
        }
        self.pending.remove(label)
    }
}

fn registry() -> &'static Mutex<RevealRegistry> {
    static REG: OnceLock<Mutex<RevealRegistry>> = OnceLock::new();
    REG.get_or_init(|| Mutex::new(RevealRegistry::default()))
}

pub fn is_webview_ready(label: &str) -> bool {
    registry()
        .lock()
        .map(|reg| reg.ready_labels.contains(label))
        .unwrap_or(false)
}

pub fn has_pending_reveal(label: &str) -> bool {
    registry()
        .lock()
        .map(|reg| reg.pending.contains_key(label))
        .unwrap_or(false)
}

pub fn mark_webview_ready(label: &str) {
    if let Ok(mut reg) = registry().lock() {
        reg.mark_ready(label);
    }
}

/// Cancels any armed reveal (and invalidates any in-flight main-thread reveal closure) for `label`.
/// Returns `true` if a pending reveal was armed at the time of cancellation.
pub fn cancel_reveal(label: &str) -> bool {
    registry()
        .lock()
        .map(|mut reg| reg.cancel(label))
        .unwrap_or(false)
}

/// Clears ready state and cancels pending reveals when `WindowEvent::Destroyed` fires.
pub fn on_window_destroyed(label: &str) {
    if let Ok(mut reg) = registry().lock() {
        reg.on_destroyed(label);
    }
}

/// Arms a deferred reveal for `label`. `on_reveal` executes at most once on the main thread when
/// either `reveal_transparent_window` arrives from the frontend (matching `expected_seq` if set)
/// or `fallback_ms` elapses without cancellation.
pub fn arm_reveal(
    app: &AppHandle,
    label: &str,
    expected_seq: Option<u64>,
    fallback_ms: u64,
    on_reveal: RevealCallback,
) -> u64 {
    let token = match registry().lock() {
        Ok(mut reg) => reg.arm(label, expected_seq, on_reveal),
        Err(_) => return 0,
    };
    if fallback_ms > 0 {
        let app_fb = app.clone();
        let label_fb = label.to_string();
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(Duration::from_millis(fallback_ms)).await;
            let _ = trigger_reveal_by_token(&app_fb, &label_fb, token, true);
        });
    }
    token
}

fn dispatch_claimed_reveal(
    app: &AppHandle,
    label: &str,
    claimed: PendingReveal,
    from_fallback: bool,
) {
    let app_main = app.clone();
    let label_owned = label.to_string();
    let expected_gen = claimed.generation;
    let on_reveal = claimed.on_reveal;
    let _ = app.run_on_main_thread(move || {
        let still_valid = registry()
            .lock()
            .map(|mut reg| {
                if reg.current_generation(&label_owned) != expected_gen {
                    return false;
                }
                reg.ready_labels.insert(label_owned.clone());
                true
            })
            .unwrap_or(false);
        if !still_valid {
            return;
        }
        let Some(win) = app_main.get_webview_window(&label_owned) else {
            on_window_destroyed(&label_owned);
            return;
        };
        on_reveal(&app_main, &win, from_fallback);
    });
}

pub fn trigger_reveal_from_frontend(app: &AppHandle, label: &str, seq: Option<u64>) -> bool {
    if app.get_webview_window(label).is_none() {
        on_window_destroyed(label);
        return false;
    }
    let claimed = registry()
        .lock()
        .ok()
        .and_then(|mut reg| reg.claim_from_frontend(label, seq));
    let Some(entry) = claimed else {
        return false;
    };
    dispatch_claimed_reveal(app, label, entry, false);
    true
}

fn trigger_reveal_by_token(
    app: &AppHandle,
    label: &str,
    token: u64,
    from_fallback: bool,
) -> bool {
    let claimed = registry()
        .lock()
        .ok()
        .and_then(|mut reg| reg.claim_by_token(label, token));
    let Some(entry) = claimed else {
        return false;
    };
    dispatch_claimed_reveal(app, label, entry, from_fallback);
    true
}

/// Unified IPC command called by every transparent secondary window once its first transparent frame
/// has committed to WebKit. Tauri supplies `window`, so the caller cannot spoof another window label.
#[tauri::command]
pub fn reveal_transparent_window(window: WebviewWindow, seq: Option<u64>) -> bool {
    trigger_reveal_from_frontend(window.app_handle(), window.label(), seq)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn noop_cb() -> RevealCallback {
        Box::new(|_, _, _| {})
    }

    #[test]
    fn registry_claims_once_validates_seq_and_rejects_stale_tokens() {
        let mut reg = RevealRegistry::default();
        let t1 = reg.arm("clipboard", Some(4), noop_cb());

        // Mismatched or missing seq must not claim or clear pending entry.
        assert!(reg.claim_from_frontend("clipboard", None).is_none());
        assert!(reg.claim_from_frontend("clipboard", Some(3)).is_none());
        assert!(reg.pending.contains_key("clipboard"));

        // Matching seq claims exactly once.
        let claimed = reg.claim_from_frontend("clipboard", Some(4));
        assert!(claimed.is_some());
        assert!(reg.claim_from_frontend("clipboard", Some(4)).is_none());
        // Late fallback timer for the same token is a no-op.
        assert!(reg.claim_by_token("clipboard", t1).is_none());

        // Superseding arm invalidates previous token and bumps generation.
        let t2 = reg.arm("clipboard", Some(5), noop_cb());
        let g2 = reg.current_generation("clipboard");
        let t3 = reg.arm("clipboard", Some(6), noop_cb());
        assert_ne!(t2, t3);
        assert!(reg.current_generation("clipboard") > g2);
        assert!(reg.claim_by_token("clipboard", t2).is_none());
        assert!(reg.claim_by_token("clipboard", t3).is_some());
    }

    #[test]
    fn registry_seqless_windows_claim_cancel_and_reset_on_destroy() {
        let mut reg = RevealRegistry::default();
        let t1 = reg.arm("palette", None, noop_cb());
        let g1 = reg.current_generation("palette");

        // Cancel invalidates both pending map and generation for any queued main-thread closure.
        assert!(reg.cancel("palette"));
        assert!(!reg.cancel("palette"));
        assert!(reg.current_generation("palette") > g1);
        assert!(reg.claim_by_token("palette", t1).is_none());
        // A late first-paint signal after cancel must NOT show the cancelled window,
        // yet MUST mark the webview ready so the next open is instant instead of stalling 500ms.
        assert!(reg.claim_from_frontend("palette", None).is_none());
        assert!(reg.ready_labels.contains("palette"));

        // Ready state resets cleanly when the window is destroyed.
        reg.on_destroyed("palette");
        assert!(!reg.ready_labels.contains("palette"));
        assert!(!reg.pending.contains_key("palette"));

        // Seq-less reveal accepts None (or any seq) and marks ready.
        let _ = reg.arm("palette", None, noop_cb());
        assert!(reg.claim_from_frontend("palette", None).is_some());
        assert!(reg.ready_labels.contains("palette"));
    }

    #[test]
    fn transparent_init_script_handles_early_document_start() {
        assert!(TRANSPARENT_INIT_SCRIPT.contains("window-transparent"));
        assert!(TRANSPARENT_INIT_SCRIPT.contains("MutationObserver"));
    }

    #[test]
    fn transparent_window_styles_have_valid_macos_collection_behaviors() {
        const CAN_JOIN_ALL_SPACES: usize = 1 << 0;
        const MOVE_TO_ACTIVE_SPACE: usize = 1 << 1;
        const MANAGED: usize = 1 << 2;
        const TRANSIENT: usize = 1 << 3;
        const STATIONARY: usize = 1 << 4;
        const PARTICIPATES_IN_CYCLE: usize = 1 << 5;
        const IGNORES_CYCLE: usize = 1 << 6;
        const FULLSCREEN_PRIMARY: usize = 1 << 7;
        const FULLSCREEN_AUXILIARY: usize = 1 << 8;
        const FULLSCREEN_NONE: usize = 1 << 9;

        let styles = [
            TransparentWindowStyle::POPUP_ACTIVE,
            TransparentWindowStyle::POPUP_INACTIVE,
            TransparentWindowStyle::MENUBAR_POPOVER,
            TransparentWindowStyle::FLOATING_ALL_SPACES,
            TransparentWindowStyle::FLOATING_CURRENT_SPACE,
        ];
        for style in styles {
            let cb = style.mac_collection_behavior;
            assert!(
                !((cb & CAN_JOIN_ALL_SPACES) != 0 && (cb & MOVE_TO_ACTIVE_SPACE) != 0),
                "CanJoinAllSpaces and MoveToActiveSpace are mutually exclusive: 0x{cb:x}"
            );
            let expose_bits = (cb & (MANAGED | TRANSIENT | STATIONARY)).count_ones();
            assert!(
                expose_bits <= 1,
                "at most one of Managed/Transient/Stationary may be set: 0x{cb:x}"
            );
            assert!(
                !((cb & PARTICIPATES_IN_CYCLE) != 0 && (cb & IGNORES_CYCLE) != 0),
                "ParticipatesInCycle and IgnoresCycle are mutually exclusive: 0x{cb:x}"
            );
            let fs_bits =
                (cb & (FULLSCREEN_PRIMARY | FULLSCREEN_AUXILIARY | FULLSCREEN_NONE)).count_ones();
            assert!(
                fs_bits <= 1,
                "at most one fullscreen collection behavior may be set: 0x{cb:x}"
            );
            if style.all_workspaces {
                assert_ne!(cb & CAN_JOIN_ALL_SPACES, 0);
                assert_ne!(cb & FULLSCREEN_AUXILIARY, 0);
                assert_ne!(cb & IGNORES_CYCLE, 0);
            }
        }
    }

    #[test]
    fn fullscreen_overlay_label_classification_separates_transient_popups_from_pins() {
        for label in [
            "clipboard",
            "palette",
            "ai-popup",
            "menubar",
            "ibar",
            "capture",
            "capture-0",
            "capture-1",
        ] {
            assert!(
                is_transient_fullscreen_popup_label(label),
                "expected {label} to be transient fullscreen popup"
            );
            assert!(
                is_fullscreen_overlay_label(label),
                "expected {label} to be fullscreen overlay"
            );
        }
        // Long-lived pins can float over fullscreen, but must not hold transient overlay locks.
        assert!(is_fullscreen_overlay_label("pin-abc"));
        assert!(!is_transient_fullscreen_popup_label("pin-abc"));

        for label in ["main", "note-123", "other"] {
            assert!(
                !is_fullscreen_overlay_label(label),
                "expected {label} not to be fullscreen overlay"
            );
            assert!(
                !is_transient_fullscreen_popup_label(label),
                "expected {label} not to be transient popup"
            );
        }
    }

    #[test]
    fn visibility_epoch_invalidates_stale_hide_after_newer_arm_or_show() {
        let mut reg = RevealRegistry::default();
        let hide_ep = reg.bump_visibility_epoch("clipboard");
        assert_eq!(reg.current_visibility_epoch("clipboard"), hide_ep);

        // Arming a newer reveal or marking shown advances the epoch so any stale queued hide skips.
        let _ = reg.arm("clipboard", Some(1), noop_cb());
        assert_ne!(reg.current_visibility_epoch("clipboard"), hide_ep);

        let hide_ep2 = reg.bump_visibility_epoch("clipboard");
        reg.on_destroyed("clipboard");
        assert_ne!(reg.current_visibility_epoch("clipboard"), hide_ep2);
    }
}
