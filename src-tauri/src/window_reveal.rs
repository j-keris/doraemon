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
        // CanJoinAllSpaces (1<<0) | Stationary (1<<4) | FullScreenAuxiliary (1<<8)
        mac_collection_behavior: (1 << 0) | (1 << 4) | (1 << 8),
        all_workspaces: true,
        activate: true,
    };

    /// NSPopUpMenuWindowLevel (101) without stealing app activation (ai-popup bar, ibar).
    pub const POPUP_INACTIVE: Self = Self {
        mac_level: 101,
        // CanJoinAllSpaces (1<<0) | Stationary (1<<4) | FullScreenAuxiliary (1<<8)
        mac_collection_behavior: (1 << 0) | (1 << 4) | (1 << 8),
        all_workspaces: true,
        activate: false,
    };

    /// NSStatusWindowLevel (25) — tray popover that joins all Spaces transiently (menubar).
    pub const MENUBAR_POPOVER: Self = Self {
        mac_level: 25,
        // CanJoinAllSpaces (1<<0) | Transient (1<<3) | Stationary (1<<4) | FullScreenAuxiliary (1<<8)
        mac_collection_behavior: (1 << 0) | (1 << 3) | (1 << 4) | (1 << 8),
        all_workspaces: true,
        activate: true,
    };

    /// NSFloatingWindowLevel (3) across Spaces (pin-*).
    pub const FLOATING_ALL_SPACES: Self = Self {
        mac_level: 3,
        // CanJoinAllSpaces (1<<0) | FullScreenAuxiliary (1<<8)
        mac_collection_behavior: (1 << 0) | (1 << 8),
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

    fn arm(
        &mut self,
        label: &str,
        expected_seq: Option<u64>,
        on_reveal: RevealCallback,
    ) -> u64 {
        self.next_token = self.next_token.wrapping_add(1).max(1);
        let token = self.next_token;
        let generation = self.bump_generation(label);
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
}
