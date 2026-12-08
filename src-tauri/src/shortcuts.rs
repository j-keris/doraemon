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
#[derive(Debug, Default)]
struct DoubleTapDetector {
    stage: TapStage,
    prev_mods: u8,
    prev_fn: bool,
}

#[cfg(any(target_os = "macos", test))]
impl DoubleTapDetector {
    fn on_interrupt(&mut self) {
        self.stage = TapStage::Idle;
    }

    fn on_flags_changed(&mut self, mods: u8, fn_down: bool, now_ms: u64) -> Option<DoubleTapMod> {
        if fn_down != self.prev_fn || fn_down {
            self.prev_fn = fn_down;
            self.prev_mods = mods;
            self.stage = TapStage::Idle;
            return None;
        }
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
        trigger_shortcut_action, DoubleTapDetector, DoubleTapMod, MOD_BIT_ALT, MOD_BIT_CMD,
        MOD_BIT_CTRL, MOD_BIT_SHIFT,
    };
    use std::collections::HashMap;
    use std::ffi::c_void;
    use std::ptr;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{mpsc, Arc, Mutex, OnceLock};
    use std::thread::JoinHandle;
    use std::time::Instant;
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

    const K_CG_EVENT_FLAG_MASK_SHIFT: u64 = 0x0002_0000;
    const K_CG_EVENT_FLAG_MASK_CONTROL: u64 = 0x0004_0000;
    const K_CG_EVENT_FLAG_MASK_ALTERNATE: u64 = 0x0008_0000;
    const K_CG_EVENT_FLAG_MASK_COMMAND: u64 = 0x0010_0000;
    const K_CG_EVENT_FLAG_MASK_SECONDARY_FN: u64 = 0x0080_0000;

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
        fn CGEventGetFlags(event: *mut c_void) -> u64;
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

    struct TapContext {
        app: AppHandle,
        bindings: Arc<Mutex<HashMap<DoubleTapMod, String>>>,
        detector: DoubleTapDetector,
        tap: *mut c_void,
        stopped: Arc<AtomicBool>,
        started_at: Instant,
    }

    struct ReadySignal {
        tx: Option<mpsc::SyncSender<Result<SendPtr, String>>>,
        rl: *mut c_void,
        source: *mut c_void,
        stopped: Arc<AtomicBool>,
    }

    struct WorkerHandle {
        run_loop: SendPtr,
        stopped: Arc<AtomicBool>,
        join: Option<JoinHandle<()>>,
    }

    struct Manager {
        bindings: Arc<Mutex<HashMap<DoubleTapMod, String>>>,
        worker: Option<WorkerHandle>,
        prev_join: Option<JoinHandle<()>>,
    }

    static MANAGER: OnceLock<Mutex<Manager>> = OnceLock::new();
    static SYNC_LOCK: OnceLock<Mutex<()>> = OnceLock::new();

    fn manager() -> &'static Mutex<Manager> {
        MANAGER.get_or_init(|| {
            Mutex::new(Manager {
                bindings: Arc::new(Mutex::new(HashMap::new())),
                worker: None,
                prev_join: None,
            })
        })
    }

    fn stop_worker_handle(mut worker: WorkerHandle) -> Option<JoinHandle<()>> {
        worker.stopped.store(true, Ordering::SeqCst);
        unsafe {
            CFRunLoopStop(worker.run_loop.0);
            CFRunLoopWakeUp(worker.run_loop.0);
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
                if tx.send(Ok(SendPtr(state.rl))).is_err() {
                    CFRelease(state.rl);
                }
            }
            if !state.source.is_null() {
                CFRunLoopSourceInvalidate(state.source);
            }
            if state.stopped.load(Ordering::SeqCst) {
                CFRunLoopStop(state.rl);
            }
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
                if !ctx.tap.is_null() {
                    unsafe { CGEventTapEnable(ctx.tap, true) };
                }
            }
            K_CG_EVENT_KEY_DOWN
            | K_CG_EVENT_LEFT_MOUSE_DOWN
            | K_CG_EVENT_RIGHT_MOUSE_DOWN
            | K_CG_EVENT_OTHER_MOUSE_DOWN => {
                ctx.detector.on_interrupt();
            }
            K_CG_EVENT_FLAGS_CHANGED => {
                let flags = unsafe { CGEventGetFlags(event) };
                let (bits, fn_down) = flags_to_mod_bits(flags);
                let now_ms = ctx.started_at.elapsed().as_millis() as u64;
                if let Some(modifier) = ctx.detector.on_flags_changed(bits, fn_down, now_ms) {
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

    pub(super) fn stop_listener() {
        let _sync_guard = SYNC_LOCK.get_or_init(|| Mutex::new(())).lock().ok();
        let mut to_join: Vec<JoinHandle<()>> = Vec::new();
        if let Ok(mut guard) = manager().lock() {
            if let Ok(mut map) = guard.bindings.lock() {
                map.clear();
            }
            if let Some(prev) = guard.prev_join.take() {
                to_join.push(prev);
            }
            if let Some(w) = guard.worker.take() {
                if let Some(j) = stop_worker_handle(w) {
                    to_join.push(j);
                }
            }
        }
        for handle in to_join {
            let deadline = Instant::now() + std::time::Duration::from_millis(400);
            while !handle.is_finished() && Instant::now() < deadline {
                std::thread::sleep(std::time::Duration::from_millis(10));
            }
            if handle.is_finished() {
                let _ = handle.join();
            }
        }
    }

    pub(super) fn sync_bindings(
        app: &AppHandle,
        next: HashMap<DoubleTapMod, String>,
    ) -> Result<(), String> {
        let _sync_guard = SYNC_LOCK
            .get_or_init(|| Mutex::new(()))
            .lock()
            .map_err(|_| "双击快捷键管理器锁异常".to_string())?;

        let mut to_join: Vec<JoinHandle<()>> = Vec::new();
        let bindings = {
            let mut guard = manager()
                .lock()
                .map_err(|_| "双击快捷键管理器锁异常".to_string())?;
            if let Ok(mut map) = guard.bindings.lock() {
                *map = next.clone();
            }
            if let Some(prev) = guard.prev_join.take() {
                to_join.push(prev);
            }
            if next.is_empty() {
                if let Some(w) = guard.worker.take() {
                    if let Some(j) = stop_worker_handle(w) {
                        to_join.push(j);
                    }
                }
                None
            } else if guard
                .worker
                .as_ref()
                .is_some_and(|w| w.join.as_ref().is_some_and(JoinHandle::is_finished))
            {
                if let Some(w) = guard.worker.take() {
                    if let Some(j) = stop_worker_handle(w) {
                        to_join.push(j);
                    }
                }
                Some(Arc::clone(&guard.bindings))
            } else if guard.worker.is_some() {
                None
            } else {
                Some(Arc::clone(&guard.bindings))
            }
        };

        // Join outside MANAGER lock so exiting workers can clear their run_loop slot without deadlock.
        for handle in to_join {
            let _ = handle.join();
        }

        let Some(bindings) = bindings else {
            return Ok(());
        };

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
        let worker_stopped = Arc::clone(&stopped);
        let (tx, rx) = mpsc::sync_channel::<Result<SendPtr, String>>(1);

        let join_handle = std::thread::Builder::new()
            .name("doraemon-double-tap".to_string())
            .spawn(move || unsafe {
                let ctx = Box::new(TapContext {
                    app: app_handle,
                    bindings,
                    detector: DoubleTapDetector::default(),
                    tap: ptr::null_mut(),
                    stopped: Arc::clone(&worker_stopped),
                    started_at: Instant::now(),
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

                (*ctx_ptr).tap = tap;
                let rl = CFRunLoopGetCurrent();
                CFRunLoopAddSource(rl, source, kCFRunLoopCommonModes);
                CGEventTapEnable(tap, true);

                // Publish `rl` from a one-shot source0 inside CFRunLoopRun() so CFRunLoopStop never fires pre-run.
                let ready_ptr = Box::into_raw(Box::new(ReadySignal {
                    tx: Some(tx),
                    rl,
                    source: ptr::null_mut(),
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
                (*ready_ptr).source = ready_source;
                CFRunLoopAddSource(rl, ready_source, kCFRunLoopCommonModes);
                CFRunLoopSourceSignal(ready_source);

                if !worker_stopped.load(Ordering::SeqCst) {
                    CFRunLoopRun();
                }

                CFRunLoopSourceInvalidate(ready_source);
                CFRelease(ready_source);
                drop(Box::from_raw(ready_ptr));

                CGEventTapEnable(tap, false);
                CFRunLoopSourceInvalidate(source);
                CFMachPortInvalidate(tap);
                CFRelease(source);
                CFRelease(tap);
                drop(Box::from_raw(ctx_ptr));

                if let Ok(mut guard) = manager().lock() {
                    let is_current = guard.worker.as_ref().is_some_and(|w| w.run_loop.0 == rl);
                    if is_current {
                        if let Some(mut w) = guard.worker.take() {
                            CFRelease(w.run_loop.0);
                            if let Some(j) = w.join.take() {
                                guard.prev_join = Some(j);
                            }
                        }
                    }
                }
            })
            .map_err(|e| format!("无法启动双击快捷键监听线程: {e}"))?;

        match rx.recv() {
            Ok(Ok(rl)) => {
                if let Ok(mut guard) = manager().lock() {
                    guard.worker = Some(WorkerHandle {
                        run_loop: rl,
                        stopped,
                        join: Some(join_handle),
                    });
                    Ok(())
                } else {
                    stopped.store(true, Ordering::SeqCst);
                    unsafe {
                        CFRunLoopStop(rl.0);
                        CFRunLoopWakeUp(rl.0);
                        CFRelease(rl.0);
                    }
                    let _ = join_handle.join();
                    Err("双击快捷键管理器锁异常".to_string())
                }
            }
            Ok(Err(err)) => {
                let _ = join_handle.join();
                Err(err)
            }
            Err(_) => {
                let _ = join_handle.join();
                Err("双击快捷键监听线程意外退出".to_string())
            }
        }
    }
}

#[cfg(not(target_os = "macos"))]
mod double_tap_platform {
    use super::DoubleTapMod;
    use std::collections::HashMap;
    use tauri::AppHandle;

    // shortcut: global double-tap modifier hook is macOS-only (CGEventTap); add Win32 WH_KEYBOARD_LL / Linux listener when shipping those targets.
    pub(super) fn stop_listener() {}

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
}
