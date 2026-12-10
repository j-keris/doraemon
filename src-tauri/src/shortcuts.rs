use crate::commands;
use std::collections::{HashMap, HashSet};
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, ShortcutState};

#[cfg(any(target_os = "macos", test))]
const DOUBLE_TAP_MAX_HOLD_MS: u64 = 500;
#[cfg(any(target_os = "macos", test))]
const DOUBLE_TAP_MAX_GAP_MS: u64 = 450;

#[cfg(any(target_os = "macos", test))]
const MOD_BIT_SHIFT: u8 = 1 << 0;
#[cfg(any(target_os = "macos", test))]
const MOD_BIT_CTRL: u8 = 1 << 1;
#[cfg(any(target_os = "macos", test))]
const MOD_BIT_ALT: u8 = 1 << 2;
#[cfg(any(target_os = "macos", test))]
const MOD_BIT_CMD: u8 = 1 << 3;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
enum DoubleTapMod {
    Shift,
    Ctrl,
    Alt,
    Cmd,
}

impl DoubleTapMod {
    fn from_token(token: &str) -> Option<Self> {
        match token.trim().to_ascii_lowercase().as_str() {
            "shift" => Some(Self::Shift),
            "ctrl" | "control" => Some(Self::Ctrl),
            "alt" | "option" | "opt" => Some(Self::Alt),
            "cmd" | "command" | "meta" | "super" => Some(Self::Cmd),
            "cmdorctrl" | "commandorcontrol" => {
                #[cfg(target_os = "macos")]
                {
                    Some(Self::Cmd)
                }
                #[cfg(not(target_os = "macos"))]
                {
                    Some(Self::Ctrl)
                }
            }
            _ => None,
        }
    }

    fn norm_key(self) -> &'static str {
        match self {
            Self::Shift => "double:shift",
            Self::Ctrl => "double:ctrl",
            Self::Alt => "double:alt",
            Self::Cmd => "double:cmd",
        }
    }

    #[cfg(any(target_os = "macos", test))]
    fn from_single_bit(bits: u8) -> Option<Self> {
        match bits {
            MOD_BIT_SHIFT => Some(Self::Shift),
            MOD_BIT_CTRL => Some(Self::Ctrl),
            MOD_BIT_ALT => Some(Self::Alt),
            MOD_BIT_CMD => Some(Self::Cmd),
            _ => None,
        }
    }
}

#[cfg(any(target_os = "macos", test))]
impl DoubleTapMod {
    fn bit(self) -> u8 {
        match self {
            Self::Shift => MOD_BIT_SHIFT,
            Self::Ctrl => MOD_BIT_CTRL,
            Self::Alt => MOD_BIT_ALT,
            Self::Cmd => MOD_BIT_CMD,
        }
    }
}

fn parse_double_tap_modifier(accel: &str) -> Option<DoubleTapMod> {
    let mut parts = accel.split('+');
    let first = DoubleTapMod::from_token(parts.next()?)?;
    let second = DoubleTapMod::from_token(parts.next()?)?;
    if parts.next().is_some() || first != second {
        return None;
    }
    Some(first)
}

#[cfg(any(target_os = "macos", test))]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
enum TapStage {
    #[default]
    Idle,
    Down1 {
        modifier: DoubleTapMod,
        at_ms: u64,
    },
    Up1 {
        modifier: DoubleTapMod,
        at_ms: u64,
    },
    Down2 {
        modifier: DoubleTapMod,
        at_ms: u64,
    },
}

#[cfg(any(target_os = "macos", test))]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum KeyEventKind {
    Modifier {
        modifier: DoubleTapMod,
        side_down: Option<bool>,
        solo_down: Option<bool>,
    },
    OtherModifierKey,
    Unknown,
}

#[cfg(any(target_os = "macos", test))]
#[derive(Debug, Default)]
struct DoubleTapDetector {
    stage: TapStage,
    prev_mods: u8,
    prev_fn: bool,
}

#[cfg(any(target_os = "macos", test))]
impl DoubleTapDetector {
    fn reset(&mut self) {
        self.stage = TapStage::Idle;
        self.prev_mods = 0;
        self.prev_fn = false;
    }

    #[cfg(test)]
    fn on_interrupt(&mut self) {
        self.stage = TapStage::Idle;
    }

    fn on_interrupt_with_flags(&mut self, mods: u8, fn_down: bool) {
        self.stage = TapStage::Idle;
        self.prev_mods = mods;
        self.prev_fn = fn_down;
    }

    fn expire_stale_stage(&mut self, now_ms: u64) {
        match self.stage {
            TapStage::Down1 { at_ms, .. } | TapStage::Down2 { at_ms, .. }
                if now_ms.saturating_sub(at_ms) > DOUBLE_TAP_MAX_HOLD_MS =>
            {
                self.stage = TapStage::Idle;
            }
            TapStage::Up1 { at_ms, .. }
                if now_ms.saturating_sub(at_ms) > DOUBLE_TAP_MAX_GAP_MS =>
            {
                self.stage = TapStage::Idle;
            }
            _ => {}
        }
    }

    #[cfg(test)]
    fn on_flags_changed(&mut self, mods: u8, fn_down: bool, now_ms: u64) -> Option<DoubleTapMod> {
        self.on_flags_changed_with_key(mods, fn_down, KeyEventKind::Unknown, now_ms)
    }

    fn on_flags_changed_with_key(
        &mut self,
        mods: u8,
        fn_down: bool,
        key: KeyEventKind,
        now_ms: u64,
    ) -> Option<DoubleTapMod> {
        self.expire_stale_stage(now_ms);

        if fn_down {
            self.prev_fn = true;
            self.prev_mods = mods;
            self.stage = TapStage::Idle;
            return None;
        }

        if self.prev_fn {
            self.prev_fn = false;
            // Self-heal stale `prev_fn` (e.g. missed Fn/Globe release) when a genuine solo tracked
            // modifier press arrives with `fn_down == false`.
            let healed_press = matches!(
                key,
                KeyEventKind::Modifier {
                    modifier,
                    solo_down: Some(true),
                    ..
                } if DoubleTapMod::from_single_bit(mods) == Some(modifier)
            );
            if !healed_press {
                self.prev_mods = mods;
                self.stage = TapStage::Idle;
                return None;
            }
            self.prev_mods = 0;
        }

        match key {
            KeyEventKind::OtherModifierKey => {
                self.prev_mods = mods;
                self.stage = TapStage::Idle;
                None
            }
            KeyEventKind::Modifier {
                modifier: kmod,
                side_down,
                solo_down,
            } => {
                let prev = self.prev_mods;
                self.prev_mods = mods;

                if mods == 0 {
                    if side_down == Some(true) {
                        self.stage = TapStage::Idle;
                        return None;
                    }
                    return match self.stage {
                        TapStage::Down1 { modifier, at_ms }
                            if modifier == kmod
                                && now_ms.saturating_sub(at_ms) <= DOUBLE_TAP_MAX_HOLD_MS =>
                        {
                            self.stage = TapStage::Up1 {
                                modifier,
                                at_ms: now_ms,
                            };
                            None
                        }
                        TapStage::Down2 { modifier, at_ms }
                            if modifier == kmod
                                && now_ms.saturating_sub(at_ms) <= DOUBLE_TAP_MAX_HOLD_MS =>
                        {
                            self.stage = TapStage::Idle;
                            Some(modifier)
                        }
                        _ => {
                            self.stage = TapStage::Idle;
                            None
                        }
                    };
                }

                if let Some(active_mod) = DoubleTapMod::from_single_bit(mods) {
                    // Reject releasing a different modifier (e.g. Ctrl up while Alt stays held)
                    // even after a detector reset where `prev == 0`.
                    if kmod != active_mod {
                        self.stage = TapStage::Idle;
                        return None;
                    }
                    let clean_press = match solo_down {
                        Some(true) => true,
                        Some(false) => false,
                        None => prev == 0 && mods == active_mod.bit(),
                    };
                    if clean_press {
                        self.stage = match self.stage {
                            TapStage::Up1 {
                                modifier: prev_mod,
                                at_ms,
                            } if prev_mod == active_mod
                                && now_ms.saturating_sub(at_ms) <= DOUBLE_TAP_MAX_GAP_MS =>
                            {
                                TapStage::Down2 {
                                    modifier: active_mod,
                                    at_ms: now_ms,
                                }
                            }
                            _ => TapStage::Down1 {
                                modifier: active_mod,
                                at_ms: now_ms,
                            },
                        };
                        return None;
                    }
                }

                self.stage = TapStage::Idle;
                None
            }
            KeyEventKind::Unknown => {
                // Duplicate flagsChanged with same 4-modifier mask means another flag (e.g. CapsLock)
                // or the opposite side of the same modifier changed; discard any in-progress tap.
                if mods == self.prev_mods {
                    self.stage = TapStage::Idle;
                    return None;
                }

                let prev = self.prev_mods;
                self.prev_mods = mods;

                if prev == 0 {
                    if let Some(modifier) = DoubleTapMod::from_single_bit(mods) {
                        self.stage = match self.stage {
                            TapStage::Up1 {
                                modifier: prev_mod,
                                at_ms,
                            } if prev_mod == modifier
                                && now_ms.saturating_sub(at_ms) <= DOUBLE_TAP_MAX_GAP_MS =>
                            {
                                TapStage::Down2 {
                                    modifier,
                                    at_ms: now_ms,
                                }
                            }
                            _ => TapStage::Down1 {
                                modifier,
                                at_ms: now_ms,
                            },
                        };
                    } else {
                        self.stage = TapStage::Idle;
                    }
                    return None;
                }

                if mods == 0 {
                    match self.stage {
                        TapStage::Down1 { modifier, at_ms }
                            if now_ms.saturating_sub(at_ms) <= DOUBLE_TAP_MAX_HOLD_MS =>
                        {
                            self.stage = TapStage::Up1 {
                                modifier,
                                at_ms: now_ms,
                            };
                            return None;
                        }
                        TapStage::Down2 { modifier, at_ms }
                            if now_ms.saturating_sub(at_ms) <= DOUBLE_TAP_MAX_HOLD_MS =>
                        {
                            self.stage = TapStage::Idle;
                            return Some(modifier);
                        }
                        _ => {
                            self.stage = TapStage::Idle;
                            return None;
                        }
                    }
                }

                self.stage = TapStage::Idle;
                None
            }
        }
    }
}

fn run_debounced_thread(flag: &'static std::sync::atomic::AtomicBool, f: impl FnOnce() + Send + 'static) {
    if flag
        .compare_exchange(
            false,
            true,
            std::sync::atomic::Ordering::AcqRel,
            std::sync::atomic::Ordering::Relaxed,
        )
        .is_err()
    {
        return;
    }
    std::thread::spawn(move || {
        struct FlagGuard(&'static std::sync::atomic::AtomicBool);
        impl Drop for FlagGuard {
            fn drop(&mut self) {
                self.0.store(false, std::sync::atomic::Ordering::Release);
            }
        }
        let _guard = FlagGuard(flag);
        f();
    });
}

fn trigger_shortcut_action(app: &AppHandle, action: &str) {
    static AI_IN_FLIGHT: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
    static HIDDEN_BAR_IN_FLIGHT: std::sync::atomic::AtomicBool =
        std::sync::atomic::AtomicBool::new(false);
    static WIN_PRESET_IN_FLIGHT: std::sync::atomic::AtomicBool =
        std::sync::atomic::AtomicBool::new(false);

    match action {
        "palette" => {
            let handle = app.clone();
            tauri::async_runtime::spawn_blocking(move || {
                let _ = commands::system::toggle_palette_window_internal(&handle);
            });
        }
        "clipboard" => {
            let handle = app.clone();
            tauri::async_runtime::spawn_blocking(move || {
                let _ = commands::system::toggle_clipboard_window_internal(&handle);
            });
        }
        "ai_analyze" => {
            let handle = app.clone();
            run_debounced_thread(&AI_IN_FLIGHT, move || {
                let _ = commands::ai::trigger_ai_selection_shortcut_internal(&handle);
            });
        }
        "hidden_bar" => {
            let handle = app.clone();
            run_debounced_thread(&HIDDEN_BAR_IN_FLIGHT, move || {
                let _ = crate::tray::toggle_hidden_bar(&handle);
            });
        }
        "screenshot" => {
            let handle = app.clone();
            tauri::async_runtime::spawn(async move {
                if let Err(e) =
                    commands::system::open_capture_window_internal(&handle, "screenshot").await
                {
                    eprintln!("[doraemon] screenshot shortcut error: {e}");
                }
            });
        }
        "color_picker" => {
            let handle = app.clone();
            tauri::async_runtime::spawn(async move {
                if let Err(e) =
                    commands::system::open_capture_window_internal(&handle, "color").await
                {
                    eprintln!("[doraemon] color picker shortcut error: {e}");
                }
            });
        }
        "ocr" => {
            let handle = app.clone();
            tauri::async_runtime::spawn(async move {
                if let Err(e) =
                    commands::system::open_capture_window_internal(&handle, "ocr").await
                {
                    eprintln!("[doraemon] ocr shortcut error: {e}");
                }
            });
        }
        "screen_translate" => {
            let state = app.state::<crate::db::AppState>();
            let _ = crate::translate_bridge::try_dispatch_to_chromium_extension(&state);
        }
        "pin_clipboard" => {
            let _ = commands::system::show_main_window_internal(app, Some("pin".to_string()));
            let _ = app.emit("doraemon://trigger-action", "pin-clipboard");
        }
        "win_left" | "win_right" | "win_max" | "win_center" => {
            let preset = match action {
                "win_left" => "left_half",
                "win_right" => "right_half",
                "win_max" => "maximize",
                _ => "center",
            };
            run_debounced_thread(&WIN_PRESET_IN_FLIGHT, move || {
                let _ = commands::system::apply_window_preset_internal(preset);
            });
        }
        _ => {}
    }
}

#[cfg(target_os = "macos")]
mod double_tap_platform {
    use super::{
        trigger_shortcut_action, DoubleTapDetector, DoubleTapMod, KeyEventKind, MOD_BIT_ALT,
        MOD_BIT_CMD, MOD_BIT_CTRL, MOD_BIT_SHIFT,
    };
    use std::collections::HashMap;
    use std::ffi::c_void;
    use std::ptr;
    use std::sync::atomic::{AtomicBool, AtomicU64, AtomicU8, Ordering};
    use std::sync::{mpsc, Arc, Mutex, OnceLock};
    use std::thread::JoinHandle;
    use std::time::{Duration, Instant};
    use tauri::AppHandle;

    const K_CG_SESSION_EVENT_TAP: u32 = 1;
    const K_CG_HEAD_INSERT_EVENT_TAP: u32 = 0;
    const K_CG_EVENT_TAP_OPTION_DEFAULT: u32 = 0;
    const K_CG_EVENT_TAP_OPTION_LISTEN_ONLY: u32 = 1;

    const K_CG_EVENT_LEFT_MOUSE_DOWN: u32 = 1;
    const K_CG_EVENT_RIGHT_MOUSE_DOWN: u32 = 3;
    const K_CG_EVENT_KEY_DOWN: u32 = 10;
    const K_CG_EVENT_FLAGS_CHANGED: u32 = 12;
    const K_CG_EVENT_OTHER_MOUSE_DOWN: u32 = 25;
    const K_CG_EVENT_TAP_DISABLED_BY_TIMEOUT: u32 = 0xFFFF_FFFE;
    const K_CG_EVENT_TAP_DISABLED_BY_USER_INPUT: u32 = 0xFFFF_FFFF;

    const K_CG_KEYBOARD_EVENT_KEYCODE: u32 = 9;

    const K_CG_EVENT_FLAG_MASK_SHIFT: u64 = 0x0002_0000;
    const K_CG_EVENT_FLAG_MASK_CONTROL: u64 = 0x0004_0000;
    const K_CG_EVENT_FLAG_MASK_ALTERNATE: u64 = 0x0008_0000;
    const K_CG_EVENT_FLAG_MASK_COMMAND: u64 = 0x0010_0000;
    const K_CG_EVENT_FLAG_MASK_SECONDARY_FN: u64 = 0x0080_0000;

    // Device-dependent left/right modifier masks from IOKit/hidsystem/IOLLEvent.h
    const NX_DEVICELCTLKEYMASK: u64 = 0x0000_0001;
    const NX_DEVICELSHIFTKEYMASK: u64 = 0x0000_0002;
    const NX_DEVICERSHIFTKEYMASK: u64 = 0x0000_0004;
    const NX_DEVICELCMDKEYMASK: u64 = 0x0000_0008;
    const NX_DEVICERCMDKEYMASK: u64 = 0x0000_0010;
    const NX_DEVICELALTKEYMASK: u64 = 0x0000_0020;
    const NX_DEVICERALTKEYMASK: u64 = 0x0000_0040;
    const NX_DEVICERCTLKEYMASK: u64 = 0x0000_2000;
    const ALL_DEVICE_MOD_MASKS: u64 = NX_DEVICELCTLKEYMASK
        | NX_DEVICELSHIFTKEYMASK
        | NX_DEVICERSHIFTKEYMASK
        | NX_DEVICELCMDKEYMASK
        | NX_DEVICERCMDKEYMASK
        | NX_DEVICELALTKEYMASK
        | NX_DEVICERALTKEYMASK
        | NX_DEVICERCTLKEYMASK;

    // Carbon HIToolbox virtual keycodes
    const K_VK_RIGHT_COMMAND: i64 = 0x36;
    const K_VK_COMMAND: i64 = 0x37;
    const K_VK_SHIFT: i64 = 0x38;
    const K_VK_CAPS_LOCK: i64 = 0x39;
    const K_VK_OPTION: i64 = 0x3A;
    const K_VK_CONTROL: i64 = 0x3B;
    const K_VK_RIGHT_SHIFT: i64 = 0x3C;
    const K_VK_RIGHT_OPTION: i64 = 0x3D;
    const K_VK_RIGHT_CONTROL: i64 = 0x3E;
    const K_VK_FUNCTION: i64 = 0x3F;

    const HEALTH_IDLE: u8 = 0;
    const HEALTH_RUNNING: u8 = 1;
    const HEALTH_PENDING_CHECK: u8 = 2;
    const HEALTH_PENDING_RETRY: u8 = 3;
    const HEALTH_PENDING_WAKE: u8 = 4;
    const HEALTH_NON_WAKE_INTERVAL_MS: u64 = 5000;
    const HEALTH_DEAD_RETRY_INTERVAL_MS: u64 = 1500;
    const HEALTH_PROBE_TIMEOUT_MS: u64 = 300;
    const WORKER_START_TIMEOUT_MS: u64 = 2000;
    const WORKER_STOP_WAIT_MS: u64 = 400;
    const RECOVERY_BACKOFF_MS: &[u64] = &[500, 1500, 3000];

    type CGEventTapCallBack = extern "C" fn(
        proxy: *mut c_void,
        event_type: u32,
        event: *mut c_void,
        user_info: *mut c_void,
    ) -> *mut c_void;

    #[link(name = "ApplicationServices", kind = "framework")]
    extern "C" {
        fn AXIsProcessTrusted() -> u8;
    }

    #[link(name = "CoreGraphics", kind = "framework")]
    extern "C" {
        fn CGPreflightListenEventAccess() -> bool;
        fn CGEventTapCreate(
            tap: u32,
            place: u32,
            options: u32,
            events_of_interest: u64,
            callback: CGEventTapCallBack,
            user_info: *mut c_void,
        ) -> *mut c_void;
        fn CGEventTapEnable(tap: *mut c_void, enable: bool);
        fn CGEventTapIsEnabled(tap: *mut c_void) -> bool;
        fn CGEventGetFlags(event: *mut c_void) -> u64;
        fn CGEventGetIntegerValueField(event: *mut c_void, field: u32) -> i64;
    }

    #[repr(C)]
    #[allow(dead_code)]
    struct CFRunLoopSourceContext {
        version: isize,
        info: *mut c_void,
        retain: Option<extern "C" fn(*const c_void) -> *const c_void>,
        release: Option<extern "C" fn(*const c_void)>,
        copy_description: Option<extern "C" fn(*const c_void) -> *const c_void>,
        equal: Option<extern "C" fn(*const c_void, *const c_void) -> u8>,
        hash: Option<extern "C" fn(*const c_void) -> usize>,
        schedule: Option<extern "C" fn(*mut c_void, *mut c_void, *const c_void)>,
        cancel: Option<extern "C" fn(*mut c_void, *mut c_void, *const c_void)>,
        perform: Option<extern "C" fn(*mut c_void)>,
    }

    #[link(name = "CoreFoundation", kind = "framework")]
    extern "C" {
        static kCFRunLoopCommonModes: *const c_void;
        fn CFMachPortCreateRunLoopSource(
            allocator: *const c_void,
            port: *mut c_void,
            order: isize,
        ) -> *mut c_void;
        fn CFMachPortIsValid(port: *mut c_void) -> u8;
        fn CFMachPortInvalidate(port: *mut c_void);
        fn CFRunLoopSourceCreate(
            allocator: *const c_void,
            order: isize,
            context: *mut CFRunLoopSourceContext,
        ) -> *mut c_void;
        fn CFRunLoopSourceSignal(source: *mut c_void);
        fn CFRunLoopGetCurrent() -> *mut c_void;
        fn CFRunLoopAddSource(rl: *mut c_void, source: *mut c_void, mode: *const c_void);
        fn CFRunLoopRun();
        fn CFRunLoopStop(rl: *mut c_void);
        fn CFRunLoopWakeUp(rl: *mut c_void);
        fn CFRunLoopSourceInvalidate(source: *mut c_void);
        fn CFRetain(cf: *const c_void) -> *const c_void;
        fn CFRelease(cf: *const c_void);
    }

    struct SendPtr(*mut c_void);
    unsafe impl Send for SendPtr {}

    struct HealthRequest {
        reset_detector: bool,
        reply: mpsc::SyncSender<bool>,
    }

    struct ReadyHandles {
        run_loop: SendPtr,
        health_source: SendPtr,
    }

    struct TapContext {
        app: AppHandle,
        bindings: Arc<Mutex<HashMap<DoubleTapMod, String>>>,
        detector: DoubleTapDetector,
        tap: *mut c_void,
        stopped: Arc<AtomicBool>,
        started_at: Instant,
        health_req: Arc<Mutex<Option<HealthRequest>>>,
    }

    struct ReadySignal {
        tx: Option<mpsc::SyncSender<Result<ReadyHandles, String>>>,
        rl: *mut c_void,
        ready_source: *mut c_void,
        health_source: *mut c_void,
        stopped: Arc<AtomicBool>,
    }

    struct WorkerHandle {
        run_loop: SendPtr,
        health_source: SendPtr,
        health_req: Arc<Mutex<Option<HealthRequest>>>,
        stopped: Arc<AtomicBool>,
        exited: Arc<AtomicBool>,
        join: Option<JoinHandle<()>>,
    }

    struct Manager {
        bindings: Arc<Mutex<HashMap<DoubleTapMod, String>>>,
        desired_bindings: HashMap<DoubleTapMod, String>,
        worker: Option<WorkerHandle>,
        lingering_joins: Vec<JoinHandle<()>>,
    }

    static MANAGER: OnceLock<Mutex<Manager>> = OnceLock::new();
    static SYNC_LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    static APP_SHUTDOWN: AtomicBool = AtomicBool::new(false);
    static HAS_BINDINGS: AtomicBool = AtomicBool::new(false);
    static WORKER_ALIVE: AtomicBool = AtomicBool::new(false);
    #[derive(Clone, Copy)]
    enum HealthCheckKind {
        Check,
        Retry { gen: u64 },
        Wake,
    }

    static HEALTH_STATE: AtomicU8 = AtomicU8::new(HEALTH_IDLE);
    static LAST_NON_WAKE_CHECK_MS: AtomicU64 = AtomicU64::new(0);
    static RECOVERY_RETRY_GEN: AtomicU64 = AtomicU64::new(0);
    static PENDING_RETRY_GEN: AtomicU64 = AtomicU64::new(0);
    static RECOVERY_RETRY_ATTEMPT: AtomicU8 = AtomicU8::new(0);
    static PROCESS_START: OnceLock<Instant> = OnceLock::new();

    fn cancel_recovery_retries() {
        RECOVERY_RETRY_GEN.fetch_add(1, Ordering::SeqCst);
        PENDING_RETRY_GEN.store(0, Ordering::SeqCst);
        RECOVERY_RETRY_ATTEMPT.store(0, Ordering::SeqCst);
    }

    fn schedule_recovery_retry(app: &AppHandle) {
        if APP_SHUTDOWN.load(Ordering::Acquire) || !HAS_BINDINGS.load(Ordering::Acquire) {
            return;
        }
        let attempt = RECOVERY_RETRY_ATTEMPT.fetch_add(1, Ordering::SeqCst) as usize;
        let Some(&delay_ms) = RECOVERY_BACKOFF_MS.get(attempt) else {
            return;
        };
        let retry_gen = RECOVERY_RETRY_GEN.fetch_add(1, Ordering::SeqCst) + 1;
        let app_clone = app.clone();
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(Duration::from_millis(delay_ms)).await;
            if RECOVERY_RETRY_GEN.load(Ordering::SeqCst) != retry_gen
                || APP_SHUTDOWN.load(Ordering::Acquire)
                || !HAS_BINDINGS.load(Ordering::Acquire)
                || WORKER_ALIVE.load(Ordering::Acquire)
            {
                return;
            }
            ensure_healthy_inner(&app_clone, HealthCheckKind::Retry { gen: retry_gen });
        });
    }

    fn monotonic_ms() -> u64 {
        PROCESS_START
            .get_or_init(Instant::now)
            .elapsed()
            .as_millis() as u64
    }

    fn manager() -> &'static Mutex<Manager> {
        MANAGER.get_or_init(|| {
            Mutex::new(Manager {
                bindings: Arc::new(Mutex::new(HashMap::new())),
                desired_bindings: HashMap::new(),
                worker: None,
                lingering_joins: Vec::new(),
            })
        })
    }

    fn reap_finished_joins(joins: &mut Vec<JoinHandle<()>>) {
        let mut idx = 0;
        while idx < joins.len() {
            if joins[idx].is_finished() {
                let handle = joins.swap_remove(idx);
                let _ = handle.join();
            } else {
                idx += 1;
            }
        }
    }

    fn wait_and_reap_join(handle: JoinHandle<()>, lingering: &mut Vec<JoinHandle<()>>) {
        let deadline = Instant::now() + Duration::from_millis(WORKER_STOP_WAIT_MS);
        while !handle.is_finished() && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(10));
        }
        if handle.is_finished() {
            let _ = handle.join();
        } else {
            lingering.push(handle);
        }
    }

    fn stop_worker_handle(mut worker: WorkerHandle) -> Option<JoinHandle<()>> {
        worker.stopped.store(true, Ordering::SeqCst);
        if let Ok(mut req) = worker.health_req.lock() {
            *req = None;
        }
        unsafe {
            CFRunLoopStop(worker.run_loop.0);
            CFRunLoopWakeUp(worker.run_loop.0);
            CFRelease(worker.health_source.0);
            CFRelease(worker.run_loop.0);
        }
        worker.join.take()
    }

    extern "C" fn ready_source_perform(info: *mut c_void) {
        if info.is_null() {
            return;
        }
        unsafe {
            let state = &mut *(info as *mut ReadySignal);
            if let Some(tx) = state.tx.take() {
                CFRetain(state.rl);
                CFRetain(state.health_source);
                let handles = ReadyHandles {
                    run_loop: SendPtr(state.rl),
                    health_source: SendPtr(state.health_source),
                };
                if tx.send(Ok(handles)).is_err() {
                    CFRelease(state.health_source);
                    CFRelease(state.rl);
                }
            }
            if !state.ready_source.is_null() {
                CFRunLoopSourceInvalidate(state.ready_source);
            }
            if state.stopped.load(Ordering::SeqCst) {
                CFRunLoopStop(state.rl);
            }
        }
    }

    extern "C" fn health_source_perform(info: *mut c_void) {
        if info.is_null() {
            return;
        }
        let ctx = unsafe { &mut *(info as *mut TapContext) };
        let req = ctx.health_req.lock().ok().and_then(|mut slot| slot.take());
        if ctx.stopped.load(Ordering::SeqCst) {
            if let Some(r) = req {
                let _ = r.reply.send(false);
            }
            unsafe { CFRunLoopStop(CFRunLoopGetCurrent()) };
            return;
        }

        let valid = !ctx.tap.is_null() && unsafe { CFMachPortIsValid(ctx.tap) != 0 };
        if !valid {
            if let Some(r) = req {
                let _ = r.reply.send(false);
            }
            unsafe { CFRunLoopStop(CFRunLoopGetCurrent()) };
            return;
        }

        let was_enabled = unsafe { CGEventTapIsEnabled(ctx.tap) };
        if !was_enabled {
            unsafe { CGEventTapEnable(ctx.tap, true) };
            ctx.detector.reset();
        } else if req.as_ref().is_some_and(|r| r.reset_detector) {
            ctx.detector.reset();
        }

        let now_enabled = unsafe { CGEventTapIsEnabled(ctx.tap) };
        if let Some(r) = req {
            let _ = r.reply.send(now_enabled);
        }
        if !now_enabled {
            unsafe { CFRunLoopStop(CFRunLoopGetCurrent()) };
        }
    }

    fn flags_to_mod_bits(flags: u64) -> (u8, bool) {
        let mut bits = 0u8;
        if flags & K_CG_EVENT_FLAG_MASK_SHIFT != 0 {
            bits |= MOD_BIT_SHIFT;
        }
        if flags & K_CG_EVENT_FLAG_MASK_CONTROL != 0 {
            bits |= MOD_BIT_CTRL;
        }
        if flags & K_CG_EVENT_FLAG_MASK_ALTERNATE != 0 {
            bits |= MOD_BIT_ALT;
        }
        if flags & K_CG_EVENT_FLAG_MASK_COMMAND != 0 {
            bits |= MOD_BIT_CMD;
        }
        let fn_down = flags & K_CG_EVENT_FLAG_MASK_SECONDARY_FN != 0;
        (bits, fn_down)
    }

    fn classify_flags_changed_key(keycode: i64, flags: u64) -> KeyEventKind {
        let mapped = match keycode {
            K_VK_SHIFT => Some((DoubleTapMod::Shift, NX_DEVICELSHIFTKEYMASK)),
            K_VK_RIGHT_SHIFT => Some((DoubleTapMod::Shift, NX_DEVICERSHIFTKEYMASK)),
            K_VK_CONTROL => Some((DoubleTapMod::Ctrl, NX_DEVICELCTLKEYMASK)),
            K_VK_RIGHT_CONTROL => Some((DoubleTapMod::Ctrl, NX_DEVICERCTLKEYMASK)),
            K_VK_OPTION => Some((DoubleTapMod::Alt, NX_DEVICELALTKEYMASK)),
            K_VK_RIGHT_OPTION => Some((DoubleTapMod::Alt, NX_DEVICERALTKEYMASK)),
            K_VK_COMMAND => Some((DoubleTapMod::Cmd, NX_DEVICELCMDKEYMASK)),
            K_VK_RIGHT_COMMAND => Some((DoubleTapMod::Cmd, NX_DEVICERCMDKEYMASK)),
            K_VK_CAPS_LOCK | K_VK_FUNCTION => return KeyEventKind::OtherModifierKey,
            _ => None,
        };
        let Some((modifier, this_mask)) = mapped else {
            return KeyEventKind::Unknown;
        };
        let all_side_bits = flags & ALL_DEVICE_MOD_MASKS;
        let (side_down, solo_down) = if all_side_bits != 0 {
            (
                Some((all_side_bits & this_mask) != 0),
                Some(all_side_bits == this_mask),
            )
        } else {
            (None, None)
        };
        KeyEventKind::Modifier {
            modifier,
            side_down,
            solo_down,
        }
    }

    extern "C" fn tap_callback(
        _proxy: *mut c_void,
        event_type: u32,
        event: *mut c_void,
        user_info: *mut c_void,
    ) -> *mut c_void {
        if user_info.is_null() {
            return event;
        }
        let ctx = unsafe { &mut *(user_info as *mut TapContext) };
        if ctx.stopped.load(Ordering::SeqCst) {
            unsafe { CFRunLoopStop(CFRunLoopGetCurrent()) };
            return event;
        }

        match event_type {
            K_CG_EVENT_TAP_DISABLED_BY_TIMEOUT | K_CG_EVENT_TAP_DISABLED_BY_USER_INPUT => {
                ctx.detector.reset();
                if !ctx.tap.is_null() {
                    unsafe { CGEventTapEnable(ctx.tap, true) };
                }
            }
            K_CG_EVENT_KEY_DOWN
            | K_CG_EVENT_LEFT_MOUSE_DOWN
            | K_CG_EVENT_RIGHT_MOUSE_DOWN
            | K_CG_EVENT_OTHER_MOUSE_DOWN => {
                let flags = unsafe { CGEventGetFlags(event) };
                let (bits, fn_down) = flags_to_mod_bits(flags);
                ctx.detector.on_interrupt_with_flags(bits, fn_down);
            }
            K_CG_EVENT_FLAGS_CHANGED => {
                let flags = unsafe { CGEventGetFlags(event) };
                let keycode = unsafe { CGEventGetIntegerValueField(event, K_CG_KEYBOARD_EVENT_KEYCODE) };
                let (bits, fn_down) = flags_to_mod_bits(flags);
                let key_kind = classify_flags_changed_key(keycode, flags);
                let now_ms = ctx.started_at.elapsed().as_millis() as u64;
                if let Some(modifier) =
                    ctx.detector
                        .on_flags_changed_with_key(bits, fn_down, key_kind, now_ms)
                {
                    // Use non-blocking try_lock in CGEventTap callback so active tap never stalls global input.
                    let action = ctx
                        .bindings
                        .try_lock()
                        .ok()
                        .and_then(|map| map.get(&modifier).cloned());
                    if let Some(action) = action {
                        // Dispatch off the event tap thread so slow window operations never stall input.
                        let handle = ctx.app.clone();
                        tauri::async_runtime::spawn(async move {
                            trigger_shortcut_action(&handle, &action);
                        });
                    }
                }
            }
            _ => {}
        }

        event
    }

    /// Spawns a new worker thread under `SYNC_LOCK`. Caller must ensure no active worker is stored.
    fn spawn_worker_locked(
        app: &AppHandle,
        bindings: Arc<Mutex<HashMap<DoubleTapMod, String>>>,
        lingering: &mut Vec<JoinHandle<()>>,
    ) -> Result<WorkerHandle, String> {
        let can_listen = unsafe { CGPreflightListenEventAccess() };
        let can_ax = unsafe { AXIsProcessTrusted() != 0 };
        if !can_listen && !can_ax {
            return Err(
                "需要 macOS「辅助功能」或「输入监控」权限，请在「系统设置 → 隐私与安全性」授权后重新保存或重启应用"
                    .to_string(),
            );
        }

        let app_handle = app.clone();
        let stopped = Arc::new(AtomicBool::new(false));
        let exited = Arc::new(AtomicBool::new(false));
        let health_req: Arc<Mutex<Option<HealthRequest>>> = Arc::new(Mutex::new(None));
        let worker_stopped = Arc::clone(&stopped);
        let worker_exited = Arc::clone(&exited);
        let worker_health_req = Arc::clone(&health_req);
        let (tx, rx) = mpsc::sync_channel::<Result<ReadyHandles, String>>(1);

        let join_handle = std::thread::Builder::new()
            .name("doraemon-double-tap".to_string())
            .spawn(move || unsafe {
                struct ExitGuard(Arc<AtomicBool>);
                impl Drop for ExitGuard {
                    fn drop(&mut self) {
                        self.0.store(true, Ordering::Release);
                    }
                }
                let _exit_guard = ExitGuard(worker_exited);

                let ctx = Box::new(TapContext {
                    app: app_handle,
                    bindings,
                    detector: DoubleTapDetector::default(),
                    tap: ptr::null_mut(),
                    stopped: Arc::clone(&worker_stopped),
                    started_at: Instant::now(),
                    health_req: worker_health_req,
                });
                let ctx_ptr = Box::into_raw(ctx);

                let mask: u64 = (1u64 << K_CG_EVENT_KEY_DOWN)
                    | (1u64 << K_CG_EVENT_FLAGS_CHANGED)
                    | (1u64 << K_CG_EVENT_LEFT_MOUSE_DOWN)
                    | (1u64 << K_CG_EVENT_RIGHT_MOUSE_DOWN)
                    | (1u64 << K_CG_EVENT_OTHER_MOUSE_DOWN);

                // Prefer passive ListenOnly when Input Monitoring is granted; otherwise reuse Accessibility.
                let mut tap = ptr::null_mut();
                if can_listen {
                    tap = CGEventTapCreate(
                        K_CG_SESSION_EVENT_TAP,
                        K_CG_HEAD_INSERT_EVENT_TAP,
                        K_CG_EVENT_TAP_OPTION_LISTEN_ONLY,
                        mask,
                        tap_callback,
                        ctx_ptr.cast(),
                    );
                }
                if tap.is_null() && can_ax {
                    tap = CGEventTapCreate(
                        K_CG_SESSION_EVENT_TAP,
                        K_CG_HEAD_INSERT_EVENT_TAP,
                        K_CG_EVENT_TAP_OPTION_DEFAULT,
                        mask,
                        tap_callback,
                        ctx_ptr.cast(),
                    );
                }

                if tap.is_null() {
                    drop(Box::from_raw(ctx_ptr));
                    let _ = tx.send(Err(
                        "无法创建 macOS 键盘事件监听，请检查「辅助功能」或「输入监控」权限"
                            .to_string(),
                    ));
                    return;
                }

                let source = CFMachPortCreateRunLoopSource(ptr::null(), tap, 0);
                if source.is_null() {
                    CFMachPortInvalidate(tap);
                    CFRelease(tap);
                    drop(Box::from_raw(ctx_ptr));
                    let _ = tx.send(Err("无法创建键盘监听 RunLoop Source".to_string()));
                    return;
                }

                let mut health_ctx = CFRunLoopSourceContext {
                    version: 0,
                    info: ctx_ptr.cast(),
                    retain: None,
                    release: None,
                    copy_description: None,
                    equal: None,
                    hash: None,
                    schedule: None,
                    cancel: None,
                    perform: Some(health_source_perform),
                };
                let health_source = CFRunLoopSourceCreate(ptr::null(), 0, &mut health_ctx);
                if health_source.is_null() {
                    CFRunLoopSourceInvalidate(source);
                    CFMachPortInvalidate(tap);
                    CFRelease(source);
                    CFRelease(tap);
                    drop(Box::from_raw(ctx_ptr));
                    let _ = tx.send(Err("无法创建键盘监听健康检查 Source".to_string()));
                    return;
                }

                (*ctx_ptr).tap = tap;
                let rl = CFRunLoopGetCurrent();
                CFRunLoopAddSource(rl, source, kCFRunLoopCommonModes);
                CFRunLoopAddSource(rl, health_source, kCFRunLoopCommonModes);
                CGEventTapEnable(tap, true);

                // Publish `rl` + `health_source` from a one-shot source0 inside CFRunLoopRun()
                // so CFRunLoopStop never fires pre-run.
                let ready_ptr = Box::into_raw(Box::new(ReadySignal {
                    tx: Some(tx),
                    rl,
                    ready_source: ptr::null_mut(),
                    health_source,
                    stopped: Arc::clone(&worker_stopped),
                }));
                let mut ready_ctx = CFRunLoopSourceContext {
                    version: 0,
                    info: ready_ptr.cast(),
                    retain: None,
                    release: None,
                    copy_description: None,
                    equal: None,
                    hash: None,
                    schedule: None,
                    cancel: None,
                    perform: Some(ready_source_perform),
                };
                let ready_source = CFRunLoopSourceCreate(ptr::null(), 0, &mut ready_ctx);
                if ready_source.is_null() {
                    CGEventTapEnable(tap, false);
                    CFRunLoopSourceInvalidate(health_source);
                    CFRelease(health_source);
                    CFRunLoopSourceInvalidate(source);
                    CFMachPortInvalidate(tap);
                    CFRelease(source);
                    CFRelease(tap);
                    drop(Box::from_raw(ctx_ptr));
                    let mut ready_box = Box::from_raw(ready_ptr);
                    if let Some(tx) = ready_box.tx.take() {
                        let _ = tx.send(Err("无法创建键盘监听就绪信号 Source".to_string()));
                    }
                    return;
                }
                (*ready_ptr).ready_source = ready_source;
                CFRunLoopAddSource(rl, ready_source, kCFRunLoopCommonModes);
                CFRunLoopSourceSignal(ready_source);

                if !worker_stopped.load(Ordering::SeqCst) {
                    CFRunLoopRun();
                }

                // Invalidate all RunLoop sources BEFORE freeing TapContext so no callback can run after drop.
                CFRunLoopSourceInvalidate(ready_source);
                CFRelease(ready_source);
                drop(Box::from_raw(ready_ptr));

                CFRunLoopSourceInvalidate(health_source);
                CFRelease(health_source);

                CGEventTapEnable(tap, false);
                CFRunLoopSourceInvalidate(source);
                CFMachPortInvalidate(tap);
                CFRelease(source);
                CFRelease(tap);
                drop(Box::from_raw(ctx_ptr));
            })
            .map_err(|e| format!("无法启动双击快捷键监听线程: {e}"))?;

        match rx.recv_timeout(Duration::from_millis(WORKER_START_TIMEOUT_MS)) {
            Ok(Ok(handles)) => Ok(WorkerHandle {
                run_loop: handles.run_loop,
                health_source: handles.health_source,
                health_req,
                stopped,
                exited,
                join: Some(join_handle),
            }),
            Ok(Err(err)) => {
                wait_and_reap_join(join_handle, lingering);
                Err(err)
            }
            Err(_) => {
                stopped.store(true, Ordering::SeqCst);
                wait_and_reap_join(join_handle, lingering);
                Err("双击快捷键监听线程启动超时或意外退出".to_string())
            }
        }
    }

    pub(super) fn stop_listener() {
        // One-way shutdown gate: prevents queued save_settings / health recovery from restarting tap.
        APP_SHUTDOWN.store(true, Ordering::SeqCst);
        HAS_BINDINGS.store(false, Ordering::SeqCst);
        WORKER_ALIVE.store(false, Ordering::SeqCst);
        cancel_recovery_retries();
        let _sync_guard = SYNC_LOCK.get_or_init(|| Mutex::new(())).lock().ok();
        let mut lingering = Vec::new();
        let mut active_join = None;
        if let Ok(mut guard) = manager().lock() {
            guard.desired_bindings.clear();
            if let Ok(mut map) = guard.bindings.lock() {
                map.clear();
            }
            if let Some(w) = guard.worker.take() {
                active_join = stop_worker_handle(w);
            }
            lingering = std::mem::take(&mut guard.lingering_joins);
        }
        if let Some(j) = active_join {
            wait_and_reap_join(j, &mut lingering);
        }
        reap_finished_joins(&mut lingering);
    }

    pub(super) fn sync_bindings(
        app: &AppHandle,
        next: HashMap<DoubleTapMod, String>,
    ) -> Result<(), String> {
        let _sync_guard = SYNC_LOCK
            .get_or_init(|| Mutex::new(()))
            .lock()
            .map_err(|_| "双击快捷键管理器锁异常".to_string())?;

        if APP_SHUTDOWN.load(Ordering::SeqCst) {
            return Ok(());
        }

        let mut stop_join: Option<JoinHandle<()>> = None;
        let mut lingering: Vec<JoinHandle<()>> = Vec::new();
        let bindings_to_spawn = {
            let mut guard = manager()
                .lock()
                .map_err(|_| "双击快捷键管理器锁异常".to_string())?;
            reap_finished_joins(&mut guard.lingering_joins);
            guard.desired_bindings = next.clone();
            if let Ok(mut map) = guard.bindings.lock() {
                *map = next.clone();
            }
            HAS_BINDINGS.store(!next.is_empty(), Ordering::SeqCst);

            if next.is_empty() {
                if let Some(w) = guard.worker.take() {
                    stop_join = stop_worker_handle(w);
                }
                WORKER_ALIVE.store(false, Ordering::SeqCst);
                cancel_recovery_retries();
                lingering = std::mem::take(&mut guard.lingering_joins);
                None
            } else {
                let worker_dead = guard.worker.as_ref().is_some_and(|w| {
                    w.exited.load(Ordering::Acquire)
                        || w.join.as_ref().is_some_and(JoinHandle::is_finished)
                });
                if worker_dead {
                    if let Some(w) = guard.worker.take() {
                        stop_join = stop_worker_handle(w);
                    }
                    WORKER_ALIVE.store(false, Ordering::SeqCst);
                    lingering = std::mem::take(&mut guard.lingering_joins);
                    Some(Arc::clone(&guard.bindings))
                } else if guard.worker.is_some() {
                    None
                } else {
                    lingering = std::mem::take(&mut guard.lingering_joins);
                    Some(Arc::clone(&guard.bindings))
                }
            }
        };

        if let Some(j) = stop_join {
            wait_and_reap_join(j, &mut lingering);
        }
        reap_finished_joins(&mut lingering);

        let Some(bindings) = bindings_to_spawn else {
            if let Ok(mut guard) = manager().lock() {
                guard.lingering_joins.extend(lingering);
            }
            return Ok(());
        };

        let spawn_res = spawn_worker_locked(app, bindings, &mut lingering);
        if let Ok(mut guard) = manager().lock() {
            guard.lingering_joins.extend(lingering);
            match spawn_res {
                Ok(worker) => {
                    guard.worker = Some(worker);
                    WORKER_ALIVE.store(true, Ordering::SeqCst);
                    cancel_recovery_retries();
                    Ok(())
                }
                Err(err) => {
                    WORKER_ALIVE.store(false, Ordering::SeqCst);
                    Err(err)
                }
            }
        } else {
            if let Ok(worker) = spawn_res {
                let _ = stop_worker_handle(worker);
            }
            WORKER_ALIVE.store(false, Ordering::SeqCst);
            Err("双击快捷键管理器锁异常".to_string())
        }
    }

    fn run_health_check_once(app: &AppHandle, kind: HealthCheckKind) {
        let Ok(_sync_guard) = SYNC_LOCK.get_or_init(|| Mutex::new(())).lock() else {
            return;
        };
        if APP_SHUTDOWN.load(Ordering::SeqCst) {
            return;
        }
        if let HealthCheckKind::Retry { gen } = kind {
            // Re-validate retry generation under SYNC_LOCK so a cancelled/superseded retry never
            // probes a freshly recovered listener or resets an in-progress double-tap gesture.
            if RECOVERY_RETRY_GEN.load(Ordering::SeqCst) != gen
                || WORKER_ALIVE.load(Ordering::Acquire)
            {
                return;
            }
        }
        let reset_detector = matches!(kind, HealthCheckKind::Wake);
        let allow_retry_on_missing_perm = matches!(kind, HealthCheckKind::Wake | HealthCheckKind::Retry { .. });

        // Phase 1: inspect worker slot & either probe live worker or prepare respawn.
        let mut probe_rx: Option<mpsc::Receiver<bool>> = None;
        let mut need_respawn = false;
        let mut stop_join: Option<JoinHandle<()>> = None;
        let mut lingering: Vec<JoinHandle<()>> = Vec::new();
        let bindings_arc: Arc<Mutex<HashMap<DoubleTapMod, String>>>;

        {
            let Ok(mut guard) = manager().lock() else {
                return;
            };
            reap_finished_joins(&mut guard.lingering_joins);
            if guard.desired_bindings.is_empty() {
                HAS_BINDINGS.store(false, Ordering::SeqCst);
                return;
            }
            bindings_arc = Arc::clone(&guard.bindings);

            match guard.worker.as_ref() {
                Some(w)
                    if !w.exited.load(Ordering::Acquire)
                        && !w.join.as_ref().is_some_and(JoinHandle::is_finished) =>
                {
                    let (tx, rx) = mpsc::sync_channel::<bool>(1);
                    if let Ok(mut slot) = w.health_req.lock() {
                        *slot = Some(HealthRequest {
                            reset_detector,
                            reply: tx,
                        });
                    }
                    unsafe {
                        CFRunLoopSourceSignal(w.health_source.0);
                        CFRunLoopWakeUp(w.run_loop.0);
                    }
                    probe_rx = Some(rx);
                }
                Some(_) => {
                    if let Some(w) = guard.worker.take() {
                        stop_join = stop_worker_handle(w);
                    }
                    WORKER_ALIVE.store(false, Ordering::SeqCst);
                    lingering = std::mem::take(&mut guard.lingering_joins);
                    need_respawn = true;
                }
                None => {
                    WORKER_ALIVE.store(false, Ordering::SeqCst);
                    lingering = std::mem::take(&mut guard.lingering_joins);
                    need_respawn = true;
                }
            }
        }

        if let Some(rx) = probe_rx {
            match rx.recv_timeout(Duration::from_millis(HEALTH_PROBE_TIMEOUT_MS)) {
                Ok(true) => {
                    WORKER_ALIVE.store(true, Ordering::SeqCst);
                    cancel_recovery_retries();
                    return;
                }
                Ok(false) | Err(_) => {
                    // Port invalid, tap disabled unrecoverably, or worker stalled -> retire & respawn now.
                    if let Ok(mut guard) = manager().lock() {
                        if let Some(w) = guard.worker.take() {
                            stop_join = stop_worker_handle(w);
                        }
                        lingering = std::mem::take(&mut guard.lingering_joins);
                    }
                    WORKER_ALIVE.store(false, Ordering::SeqCst);
                    need_respawn = true;
                }
            }
        }

        if let Some(j) = stop_join {
            wait_and_reap_join(j, &mut lingering);
        }
        reap_finished_joins(&mut lingering);

        if !need_respawn || APP_SHUTDOWN.load(Ordering::SeqCst) {
            if let Ok(mut guard) = manager().lock() {
                guard.lingering_joins.extend(lingering);
            }
            return;
        }

        let can_listen = unsafe { CGPreflightListenEventAccess() };
        let can_ax = unsafe { AXIsProcessTrusted() != 0 };
        if !can_listen && !can_ax {
            if let Ok(mut guard) = manager().lock() {
                guard.lingering_joins.extend(lingering);
            }
            if allow_retry_on_missing_perm {
                schedule_recovery_retry(app);
            }
            return;
        }

        let spawn_res = spawn_worker_locked(app, bindings_arc, &mut lingering);
        let mut should_retry = false;
        if let Ok(mut guard) = manager().lock() {
            guard.lingering_joins.extend(lingering);
            if APP_SHUTDOWN.load(Ordering::SeqCst) || guard.desired_bindings.is_empty() {
                if let Ok(worker) = spawn_res {
                    let j = stop_worker_handle(worker);
                    if let Some(handle) = j {
                        wait_and_reap_join(handle, &mut guard.lingering_joins);
                    }
                }
                WORKER_ALIVE.store(false, Ordering::SeqCst);
                cancel_recovery_retries();
                return;
            }
            match spawn_res {
                Ok(worker) => {
                    guard.worker = Some(worker);
                    WORKER_ALIVE.store(true, Ordering::SeqCst);
                    cancel_recovery_retries();
                }
                Err(e) => {
                    WORKER_ALIVE.store(false, Ordering::SeqCst);
                    should_retry = true;
                    eprintln!("[doraemon] double-tap listener recovery failed: {e}");
                }
            }
        } else if let Ok(worker) = spawn_res {
            let _ = stop_worker_handle(worker);
        }
        if should_retry {
            schedule_recovery_retry(app);
        }
    }

    pub(super) fn ensure_healthy(app: &AppHandle, is_wake_or_session: bool) {
        let kind = if is_wake_or_session {
            HealthCheckKind::Wake
        } else {
            HealthCheckKind::Check
        };
        ensure_healthy_inner(app, kind);
    }

    fn ensure_healthy_inner(app: &AppHandle, kind: HealthCheckKind) {
        if APP_SHUTDOWN.load(Ordering::Acquire) || !HAS_BINDINGS.load(Ordering::Acquire) {
            return;
        }

        match kind {
            HealthCheckKind::Wake => {
                // Fresh system wake/session event invalidates any prior retry timers and resets budget.
                cancel_recovery_retries();
            }
            HealthCheckKind::Retry { gen } => {
                if RECOVERY_RETRY_GEN.load(Ordering::SeqCst) != gen
                    || WORKER_ALIVE.load(Ordering::Acquire)
                {
                    return;
                }
            }
            HealthCheckKind::Check => {
                let now = monotonic_ms();
                let interval = if WORKER_ALIVE.load(Ordering::Acquire) {
                    HEALTH_NON_WAKE_INTERVAL_MS
                } else {
                    HEALTH_DEAD_RETRY_INTERVAL_MS
                };
                let prev = LAST_NON_WAKE_CHECK_MS.load(Ordering::Relaxed);
                if prev > 0 && now.saturating_sub(prev) < interval {
                    return;
                }
                if LAST_NON_WAKE_CHECK_MS
                    .compare_exchange(prev, now, Ordering::AcqRel, Ordering::Relaxed)
                    .is_err()
                {
                    return;
                }
            }
        }

        let desired_pending = match kind {
            HealthCheckKind::Wake => HEALTH_PENDING_WAKE,
            HealthCheckKind::Retry { .. } => HEALTH_PENDING_RETRY,
            HealthCheckKind::Check => HEALTH_PENDING_CHECK,
        };

        // Single atomic state machine preserves highest-priority pending work (`Wake > Retry > Check`)
        // and carries `retry_gen` separately so superseded retries never downgrade into a Wake reset.
        let mut spawned = false;
        let mut cur = HEALTH_STATE.load(Ordering::Acquire);
        loop {
            match cur {
                HEALTH_IDLE => {
                    match HEALTH_STATE.compare_exchange(
                        HEALTH_IDLE,
                        HEALTH_RUNNING,
                        Ordering::AcqRel,
                        Ordering::Acquire,
                    ) {
                        Ok(_) => {
                            spawned = true;
                            break;
                        }
                        Err(actual) => cur = actual,
                    }
                }
                HEALTH_RUNNING | HEALTH_PENDING_CHECK | HEALTH_PENDING_RETRY => {
                    if cur != HEALTH_RUNNING && cur >= desired_pending {
                        break;
                    }
                    if let HealthCheckKind::Retry { gen } = kind {
                        PENDING_RETRY_GEN.store(gen, Ordering::SeqCst);
                    }
                    match HEALTH_STATE.compare_exchange(
                        cur,
                        desired_pending,
                        Ordering::AcqRel,
                        Ordering::Acquire,
                    ) {
                        Ok(_) => break,
                        Err(actual) => cur = actual,
                    }
                }
                _ => break, // HEALTH_PENDING_WAKE already queued
            }
        }

        if !spawned {
            return;
        }

        let app_clone = app.clone();
        tauri::async_runtime::spawn_blocking(move || {
            let mut next_kind = kind;
            loop {
                run_health_check_once(&app_clone, next_kind);
                let mut cur = HEALTH_STATE.load(Ordering::Acquire);
                let mut should_continue = false;
                loop {
                    match cur {
                        HEALTH_RUNNING => {
                            match HEALTH_STATE.compare_exchange(
                                HEALTH_RUNNING,
                                HEALTH_IDLE,
                                Ordering::AcqRel,
                                Ordering::Acquire,
                            ) {
                                Ok(_) => break,
                                Err(actual) => cur = actual,
                            }
                        }
                        HEALTH_PENDING_WAKE => {
                            match HEALTH_STATE.compare_exchange(
                                HEALTH_PENDING_WAKE,
                                HEALTH_RUNNING,
                                Ordering::AcqRel,
                                Ordering::Acquire,
                            ) {
                                Ok(_) => {
                                    next_kind = HealthCheckKind::Wake;
                                    should_continue = true;
                                    break;
                                }
                                Err(actual) => cur = actual,
                            }
                        }
                        HEALTH_PENDING_RETRY => {
                            match HEALTH_STATE.compare_exchange(
                                HEALTH_PENDING_RETRY,
                                HEALTH_RUNNING,
                                Ordering::AcqRel,
                                Ordering::Acquire,
                            ) {
                                Ok(_) => {
                                    let rgen = PENDING_RETRY_GEN.swap(0, Ordering::SeqCst);
                                    next_kind = HealthCheckKind::Retry { gen: rgen };
                                    should_continue = true;
                                    break;
                                }
                                Err(actual) => cur = actual,
                            }
                        }
                        HEALTH_PENDING_CHECK => {
                            match HEALTH_STATE.compare_exchange(
                                HEALTH_PENDING_CHECK,
                                HEALTH_RUNNING,
                                Ordering::AcqRel,
                                Ordering::Acquire,
                            ) {
                                Ok(_) => {
                                    next_kind = HealthCheckKind::Check;
                                    should_continue = true;
                                    break;
                                }
                                Err(actual) => cur = actual,
                            }
                        }
                        _ => break,
                    }
                }
                if !should_continue || APP_SHUTDOWN.load(Ordering::Acquire) {
                    if APP_SHUTDOWN.load(Ordering::Acquire) {
                        HEALTH_STATE.store(HEALTH_IDLE, Ordering::Release);
                    }
                    break;
                }
            }
        });
    }
}

#[cfg(not(target_os = "macos"))]
mod double_tap_platform {
    use super::DoubleTapMod;
    use std::collections::HashMap;
    use tauri::AppHandle;

    // shortcut: global double-tap modifier hook is macOS-only (CGEventTap); add Win32 WH_KEYBOARD_LL / Linux listener when shipping those targets.
    pub(super) fn stop_listener() {}

    pub(super) fn ensure_healthy(_app: &AppHandle, _is_wake_or_session: bool) {}

    pub(super) fn sync_bindings(
        _app: &AppHandle,
        next: HashMap<DoubleTapMod, String>,
    ) -> Result<(), String> {
        if next.is_empty() {
            Ok(())
        } else {
            Err("当前平台暂不支持全局双击修饰键快捷键（目前支持 macOS）".to_string())
        }
    }
}

pub fn stop_double_tap_listener() {
    double_tap_platform::stop_listener();
}

pub fn ensure_double_tap_listener_healthy(app: &AppHandle, is_wake_or_session: bool) {
    double_tap_platform::ensure_healthy(app, is_wake_or_session);
}

pub fn apply_shortcuts(app: &AppHandle, shortcuts: &HashMap<String, String>) -> Vec<String> {
    let gs = app.global_shortcut();
    let _ = gs.unregister_all();

    let mut warnings = Vec::new();
    let mut seen: HashMap<String, String> = HashMap::new();
    let mut entries: Vec<(&String, &String)> = shortcuts.iter().collect();
    entries.sort_by(|a, b| a.0.cmp(b.0));

    let mut warned_dups: HashSet<String> = HashSet::new();
    let mut double_tap_bindings: HashMap<DoubleTapMod, String> = HashMap::new();
    let mut double_tap_labels: Vec<String> = Vec::new();

    for (action, accel) in entries {
        let trimmed = accel.trim();
        if trimmed.is_empty() {
            continue;
        }
        // Window preset manipulation is currently unimplemented on Windows; skip registering so we don't hijack system/GPU hotkeys (e.g. Alt+Ctrl+Arrows).
        #[cfg(target_os = "windows")]
        if matches!(
            action.as_str(),
            "win_left" | "win_right" | "win_max" | "win_center"
        ) {
            continue;
        }
        let display = trimmed.replace("CmdOrCtrl", "cmd/ctrl");
        let double_mod = parse_double_tap_modifier(trimmed);
        let norm = match double_mod {
            Some(m) => m.norm_key().to_string(),
            None => trimmed.to_ascii_lowercase(),
        };

        if let Some(prev_action) = seen.get(&norm) {
            if warned_dups.insert(format!("{action}:{norm}")) {
                warnings.push(format!(
                    "快捷键 {display} 冲突（{prev_action} 与 {action} 重复）"
                ));
            }
            continue;
        }
        seen.insert(norm, action.clone());

        if let Some(modifier) = double_mod {
            double_tap_bindings.insert(modifier, action.clone());
            double_tap_labels.push(format!("{action} ({display})"));
            continue;
        }

        let action_key = action.clone();
        if let Err(e) = gs.on_shortcut(trimmed, move |app, _shortcut, event| {
            if event.state() != ShortcutState::Pressed {
                return;
            }
            trigger_shortcut_action(app, &action_key);
        }) {
            warnings.push(format!("快捷键 {action} ({display}) 注册失败: {e}"));
        }
    }

    if let Err(err) = double_tap_platform::sync_bindings(app, double_tap_bindings) {
        warnings.push(format!(
            "双击快捷键 {} 注册失败: {err}",
            double_tap_labels.join("、")
        ));
    }

    warnings
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_double_tap_aliases_and_rejects_regular_combos() {
        assert_eq!(parse_double_tap_modifier("Ctrl+Ctrl"), Some(DoubleTapMod::Ctrl));
        assert_eq!(parse_double_tap_modifier("ctrl+control"), Some(DoubleTapMod::Ctrl));
        assert_eq!(parse_double_tap_modifier("Cmd+Cmd"), Some(DoubleTapMod::Cmd));
        assert_eq!(parse_double_tap_modifier("Super+Super"), Some(DoubleTapMod::Cmd));
        assert_eq!(parse_double_tap_modifier("Alt+Option"), Some(DoubleTapMod::Alt));
        assert_eq!(parse_double_tap_modifier("Shift+Shift"), Some(DoubleTapMod::Shift));

        assert_eq!(parse_double_tap_modifier("Ctrl+Shift"), None);
        assert_eq!(parse_double_tap_modifier("Ctrl+C"), None);
        assert_eq!(parse_double_tap_modifier("Ctrl+Ctrl+A"), None);
        assert_eq!(parse_double_tap_modifier("Ctrl"), None);
        assert_eq!(parse_double_tap_modifier(""), None);
    }

    #[test]
    fn fires_on_clean_double_tap_and_resets_after_firing() {
        let mut d = DoubleTapDetector::default();
        assert_eq!(d.on_flags_changed(MOD_BIT_CTRL, false, 0), None);
        assert_eq!(d.on_flags_changed(0, false, 80), None);
        assert_eq!(d.on_flags_changed(MOD_BIT_CTRL, false, 200), None);
        assert_eq!(d.on_flags_changed(0, false, 280), Some(DoubleTapMod::Ctrl));

        // Third tap immediately after should NOT fire a second time.
        assert_eq!(d.on_flags_changed(MOD_BIT_CTRL, false, 360), None);
        assert_eq!(d.on_flags_changed(0, false, 420), None);
    }

    #[test]
    fn rejects_slow_hold_or_gap_and_interrupted_taps() {
        // Hold too long
        let mut d = DoubleTapDetector::default();
        d.on_flags_changed(MOD_BIT_CTRL, false, 0);
        d.on_flags_changed(0, false, DOUBLE_TAP_MAX_HOLD_MS + 10);
        d.on_flags_changed(MOD_BIT_CTRL, false, DOUBLE_TAP_MAX_HOLD_MS + 60);
        assert_eq!(d.on_flags_changed(0, false, DOUBLE_TAP_MAX_HOLD_MS + 100), None);

        // Gap too long
        let mut d = DoubleTapDetector::default();
        d.on_flags_changed(MOD_BIT_CTRL, false, 0);
        d.on_flags_changed(0, false, 50);
        d.on_flags_changed(MOD_BIT_CTRL, false, 50 + DOUBLE_TAP_MAX_GAP_MS + 10);
        assert_eq!(d.on_flags_changed(0, false, 50 + DOUBLE_TAP_MAX_GAP_MS + 60), None);

        // Interrupted by keydown or mouse click (e.g. Ctrl+C / Ctrl+click)
        let mut d = DoubleTapDetector::default();
        d.on_flags_changed(MOD_BIT_CTRL, false, 0);
        d.on_interrupt();
        d.on_flags_changed(0, false, 80);
        d.on_flags_changed(MOD_BIT_CTRL, false, 150);
        assert_eq!(d.on_flags_changed(0, false, 200), None);

        // Clean double tap right after interrupted Ctrl+C still works
        d.on_flags_changed(MOD_BIT_CTRL, false, 260);
        assert_eq!(d.on_flags_changed(0, false, 310), Some(DoubleTapMod::Ctrl));

        // Second modifier added (e.g. Ctrl+Shift)
        let mut d = DoubleTapDetector::default();
        d.on_flags_changed(MOD_BIT_CTRL, false, 0);
        d.on_flags_changed(0, false, 50);
        d.on_flags_changed(MOD_BIT_CTRL, false, 120);
        d.on_flags_changed(MOD_BIT_CTRL | MOD_BIT_SHIFT, false, 140);
        d.on_flags_changed(MOD_BIT_CTRL, false, 160);
        assert_eq!(d.on_flags_changed(0, false, 180), None);

        // Unchanged modifier mask (e.g. CapsLock toggled in between)
        let mut d = DoubleTapDetector::default();
        d.on_flags_changed(MOD_BIT_CTRL, false, 0);
        d.on_flags_changed(0, false, 50);
        d.on_flags_changed(0, false, 100);
        d.on_flags_changed(MOD_BIT_CTRL, false, 150);
        assert_eq!(d.on_flags_changed(0, false, 200), None);

        // Different modifier on second tap
        let mut d = DoubleTapDetector::default();
        d.on_flags_changed(MOD_BIT_CTRL, false, 0);
        d.on_flags_changed(0, false, 50);
        d.on_flags_changed(MOD_BIT_ALT, false, 120);
        assert_eq!(d.on_flags_changed(0, false, 160), None);
    }

    #[test]
    fn self_heals_after_missed_modifier_up_and_stale_fn() {
        let alt_down = KeyEventKind::Modifier {
            modifier: DoubleTapMod::Alt,
            side_down: Some(true),
            solo_down: Some(true),
        };
        let alt_up = KeyEventKind::Modifier {
            modifier: DoubleTapMod::Alt,
            side_down: Some(false),
            solo_down: Some(false),
        };

        // 1. Lock screen (Ctrl+Cmd+Q) leaves prev_mods = CTRL|CMD; next clean Alt+Alt still fires.
        let mut d = DoubleTapDetector::default();
        d.on_flags_changed(MOD_BIT_CTRL | MOD_BIT_CMD, false, 0);
        assert_eq!(d.on_flags_changed_with_key(MOD_BIT_ALT, false, alt_down, 1000), None);
        assert_eq!(d.on_flags_changed_with_key(0, false, alt_up, 1060), None);
        assert_eq!(d.on_flags_changed_with_key(MOD_BIT_ALT, false, alt_down, 1180), None);
        assert_eq!(
            d.on_flags_changed_with_key(0, false, alt_up, 1240),
            Some(DoubleTapMod::Alt)
        );

        // 2. Missed Alt UP during Secure Input leaves stage=Down1 and prev_mods=ALT;
        //    even within hold window or after hold window, next clean Alt+Alt fires without losing tap 1.
        let mut d = DoubleTapDetector::default();
        assert_eq!(d.on_flags_changed_with_key(MOD_BIT_ALT, false, alt_down, 100), None);
        // Missed UP! Next clean Alt+Alt starts at t=250 (still inside 500ms hold window):
        assert_eq!(d.on_flags_changed_with_key(MOD_BIT_ALT, false, alt_down, 250), None);
        assert_eq!(d.on_flags_changed_with_key(0, false, alt_up, 310), None);
        assert_eq!(d.on_flags_changed_with_key(MOD_BIT_ALT, false, alt_down, 420), None);
        assert_eq!(
            d.on_flags_changed_with_key(0, false, alt_up, 470),
            Some(DoubleTapMod::Alt)
        );

        // 3. Stale prev_fn=true (missed Globe/Fn release) does not swallow next clean Alt+Alt.
        let mut d = DoubleTapDetector::default();
        assert_eq!(
            d.on_flags_changed_with_key(0, true, KeyEventKind::OtherModifierKey, 0),
            None
        );
        assert_eq!(d.on_flags_changed_with_key(MOD_BIT_ALT, false, alt_down, 500), None);
        assert_eq!(d.on_flags_changed_with_key(0, false, alt_up, 550), None);
        assert_eq!(d.on_flags_changed_with_key(MOD_BIT_ALT, false, alt_down, 660), None);
        assert_eq!(
            d.on_flags_changed_with_key(0, false, alt_up, 710),
            Some(DoubleTapMod::Alt)
        );
    }

    #[test]
    fn rejects_chord_release_after_reset_and_dual_side_modifier_hold() {
        let alt_down = KeyEventKind::Modifier {
            modifier: DoubleTapMod::Alt,
            side_down: Some(true),
            solo_down: Some(true),
        };
        let alt_up = KeyEventKind::Modifier {
            modifier: DoubleTapMod::Alt,
            side_down: Some(false),
            solo_down: Some(false),
        };
        let ctrl_up_while_alt_held = KeyEventKind::Modifier {
            modifier: DoubleTapMod::Ctrl,
            side_down: Some(false),
            solo_down: Some(false),
        };
        let both_alts_down = KeyEventKind::Modifier {
            modifier: DoubleTapMod::Alt,
            side_down: Some(true),
            solo_down: Some(false),
        };

        // After reset() (prev_mods == 0), releasing Ctrl while Alt is still held must NOT count as Alt Down1.
        let mut d = DoubleTapDetector::default();
        d.reset();
        assert_eq!(
            d.on_flags_changed_with_key(MOD_BIT_ALT, false, ctrl_up_while_alt_held, 100),
            None
        );
        assert_eq!(d.on_flags_changed_with_key(0, false, alt_up, 150), None);
        // Only one real Alt tap follows -> must NOT fire!
        assert_eq!(d.on_flags_changed_with_key(MOD_BIT_ALT, false, alt_down, 250), None);
        assert_eq!(d.on_flags_changed_with_key(0, false, alt_up, 300), None);

        // Pressing Right Alt while Left Alt is held must cancel in-progress double tap.
        let mut d = DoubleTapDetector::default();
        d.on_flags_changed_with_key(MOD_BIT_ALT, false, alt_down, 0);
        d.on_flags_changed_with_key(0, false, alt_up, 50);
        d.on_flags_changed_with_key(MOD_BIT_ALT, false, alt_down, 150);
        d.on_flags_changed_with_key(MOD_BIT_ALT, false, both_alts_down, 170);
        assert_eq!(d.on_flags_changed_with_key(0, false, alt_up, 200), None);

        // CapsLock between two Alt taps cancels the sequence.
        let mut d = DoubleTapDetector::default();
        d.on_flags_changed_with_key(MOD_BIT_ALT, false, alt_down, 0);
        d.on_flags_changed_with_key(0, false, alt_up, 50);
        d.on_flags_changed_with_key(0, false, KeyEventKind::OtherModifierKey, 100);
        d.on_flags_changed_with_key(MOD_BIT_ALT, false, alt_down, 160);
        assert_eq!(d.on_flags_changed_with_key(0, false, alt_up, 210), None);
    }
}
