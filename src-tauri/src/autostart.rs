use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard};
use tauri::AppHandle;
#[cfg(not(target_os = "macos"))]
use tauri_plugin_autostart::ManagerExt;

use crate::db::Database;
use crate::models::AppSettings;

static SETTINGS_SYNC_LOCK: Mutex<()> = Mutex::new(());

/// Serializes settings + OS autostart reads/writes/migrations/imports so concurrent
/// requests never interleave OS state mutations with SQLite persistence.
pub fn lock_settings_sync() -> MutexGuard<'static, ()> {
    SETTINGS_SYNC_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

#[cfg(any(target_os = "macos", test))]
const MACOS_APPLESCRIPT_ACTIVE_KEY: &str = "autostart_macos_applescript";

/// Extracts the enclosing `.app` bundle path from an executable inside a macOS app bundle
/// (e.g. `/Applications/Doraemon.app/Contents/MacOS/doraemon` -> `/Applications/Doraemon.app`).
#[cfg(any(target_os = "macos", test))]
fn extract_macos_app_bundle_path(path: &Path) -> Option<String> {
    let raw = path.to_string_lossy();
    let (prefix, _) = raw.split_once(".app/Contents/MacOS/")?;
    if prefix.trim().is_empty() {
        return None;
    }
    Some(format!("{prefix}.app"))
}

#[cfg(any(target_os = "macos", test))]
fn macos_login_item_name(bundle_path: &str, fallback: &str) -> String {
    Path::new(bundle_path)
        .file_stem()
        .and_then(|s| s.to_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(fallback)
        .to_string()
}

#[cfg(target_os = "macos")]
fn macos_app_bundle_path() -> Option<String> {
    let exe = std::env::current_exe().ok()?;
    let canonical = exe.canonicalize().unwrap_or(exe);
    extract_macos_app_bundle_path(&canonical)
}

#[cfg(any(target_os = "macos", test))]
fn legacy_launch_agent_plist_path_for_home(home: &Path, app_name: &str) -> Option<PathBuf> {
    let trimmed = app_name.trim();
    if trimmed.is_empty() || trimmed.contains('/') || trimmed.contains('\\') {
        return None;
    }
    Some(
        home.join("Library")
            .join("LaunchAgents")
            .join(format!("{trimmed}.plist")),
    )
}

#[cfg(target_os = "macos")]
fn legacy_launch_agent_path(app: &AppHandle) -> Option<PathBuf> {
    let home = std::env::var_os("HOME").map(PathBuf::from)?;
    legacy_launch_agent_plist_path_for_home(&home, &app.package_info().name)
}

#[cfg(target_os = "macos")]
fn legacy_launch_agent_exists(app: &AppHandle) -> bool {
    legacy_launch_agent_path(app).is_some_and(|p| p.exists())
}

/// Removes the legacy `~/Library/LaunchAgents/<AppName>.plist` written by older
/// `MacosLauncher::LaunchAgent` builds without calling `launchctl bootout`
/// (which could terminate the currently running app if it was started by launchd).
#[cfg(target_os = "macos")]
fn remove_legacy_launch_agent(app: &AppHandle) -> Result<bool, String> {
    let Some(path) = legacy_launch_agent_path(app) else {
        return Ok(false);
    };
    match std::fs::remove_file(&path) {
        Ok(()) => Ok(true),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(format!("清理旧启动项 {} 失败: {e}", path.display())),
    }
}

#[cfg(not(target_os = "macos"))]
fn enable_via_plugin(app: &AppHandle) -> Result<(), String> {
    let manager = app.autolaunch();
    if manager.is_enabled().unwrap_or(false) {
        return Ok(());
    }
    manager
        .enable()
        .map_err(|e| format!("启用开机自启动失败: {e}"))
}

#[cfg(not(target_os = "macos"))]
fn disable_via_plugin(app: &AppHandle) -> Result<(), String> {
    app.autolaunch()
        .disable()
        .map_err(|e| format!("关闭开机自启动失败: {e}"))
}

/// Resolves macOS login-item enabled status across legacy LaunchAgents, native
/// `SMAppService.mainApp`, and AppleScript fallback items.
///
/// Returning `None` preserves the saved preference when status cannot be queried
/// (e.g. Automation permission denied on macOS 12 / AppleScript fallback), preventing
/// transient permission errors from silently overwriting `launch_at_login` to `false`.
#[cfg(any(target_os = "macos", test))]
fn resolve_macos_enabled_state<F>(
    legacy_plist_exists: bool,
    sm_status: Option<SmStatus>,
    applescript_active: bool,
    query_applescript: F,
) -> Option<bool>
where
    F: FnOnce() -> Result<bool, String>,
{
    // Keep reporting enabled while the legacy LaunchAgent plist is still present
    // so a failed migration retains its retry opportunity on next launch and accurately
    // reflects that macOS will still launch the app at login.
    if legacy_plist_exists {
        return Some(true);
    }
    match sm_status {
        Some(SmStatus::Enabled) => Some(true),
        Some(SmStatus::NotRegistered | SmStatus::RequiresApproval) => {
            if applescript_active {
                query_applescript().ok()
            } else {
                Some(false)
            }
        }
        Some(SmStatus::NotFound) | None => query_applescript().ok(),
    }
}

/// Determines whether disabling macOS autostart must also invoke AppleScript removal
/// (in addition to `SMAppService.unregister` when available).
#[cfg(any(target_os = "macos", test))]
fn should_disable_applescript(
    sm_available: bool,
    sm_status_before: Option<SmStatus>,
    sm_unregister_fallback: bool,
    applescript_active: bool,
) -> bool {
    !sm_available
        || applescript_active
        || matches!(sm_status_before, None | Some(SmStatus::NotFound))
        || sm_unregister_fallback
}

/// Queries the real OS autostart registration state when reliably available.
/// Caller should hold `lock_settings_sync()` when coordinating with DB writes.
pub fn is_enabled(app: &AppHandle, db: &Database) -> Option<bool> {
    #[cfg(target_os = "macos")]
    {
        let bundle_path = macos_app_bundle_path()?;
        let item_name = macos_login_item_name(&bundle_path, &app.package_info().name);
        let legacy_exists = legacy_launch_agent_exists(app);
        let sm_status = macos::sm_main_app_status();
        let applescript_active =
            db.get_meta_value(MACOS_APPLESCRIPT_ACTIVE_KEY).as_deref() == Some("1");
        resolve_macos_enabled_state(legacy_exists, sm_status, applescript_active, || {
            macos::applescript_is_enabled(&item_name)
        })
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = db;
        app.autolaunch().is_enabled().ok()
    }
}

/// Enables or disables system launch-at-login.
/// On macOS 13+ bundled `.app`, registers the main app via `SMAppService.mainApp`
/// so it appears directly under "System Settings -> General -> Login Items & Extensions -> Open at Login".
/// Caller should hold `lock_settings_sync()` when coordinating with DB writes.
pub fn set_enabled(app: &AppHandle, db: &Database, enabled: bool) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        let Some(bundle_path) = macos_app_bundle_path() else {
            return Err(
                "当前处于开发调试模式（非 .app 安装包），请使用安装后的 Doraemon.app 修改开机自启动"
                    .to_string(),
            );
        };
        let item_name = macos_login_item_name(&bundle_path, &app.package_info().name);
        if enabled {
            if macos::sm_available() {
                match macos::sm_register_main_app() {
                    Ok(()) => {
                        // Do not clear MACOS_APPLESCRIPT_ACTIVE_KEY here: if an AppleScript
                        // fallback login item was previously registered, keep tracking it so
                        // disable() cleans up both native and fallback items.
                        if let Err(e) = remove_legacy_launch_agent(app) {
                            eprintln!("[doraemon] autostart legacy cleanup warning: {e}");
                        }
                        return Ok(());
                    }
                    Err(SmError::RequiresApproval(detail)) => {
                        return Err(format!(
                            "系统需要手动允许登录项，请在「系统设置 → 通用 → 登录项与扩展」中允许 Doraemon（{detail}）"
                        ));
                    }
                    Err(SmError::SignatureOrBundleInvalid(detail))
                    | Err(SmError::Unavailable(detail)) => {
                        eprintln!(
                            "[doraemon] SMAppService unavailable/invalid ({detail}), falling back to AppleScript Login Item"
                        );
                        macos::applescript_enable(&item_name, &bundle_path)?;
                        let _ = db.set_meta_value(MACOS_APPLESCRIPT_ACTIVE_KEY, Some("1"));
                        if let Err(e) = remove_legacy_launch_agent(app) {
                            eprintln!("[doraemon] autostart legacy cleanup warning: {e}");
                        }
                        return Ok(());
                    }
                    Err(SmError::Other(detail)) => {
                        return Err(format!("注册 macOS 登录项失败: {detail}"));
                    }
                }
            }
            macos::applescript_enable(&item_name, &bundle_path)?;
            let _ = db.set_meta_value(MACOS_APPLESCRIPT_ACTIVE_KEY, Some("1"));
            if let Err(e) = remove_legacy_launch_agent(app) {
                eprintln!("[doraemon] autostart legacy cleanup warning: {e}");
            }
            Ok(())
        } else {
            let applescript_active =
                db.get_meta_value(MACOS_APPLESCRIPT_ACTIVE_KEY).as_deref() == Some("1");
            let sm_avail = macos::sm_available();
            let sm_status_before = if sm_avail {
                macos::sm_main_app_status()
            } else {
                None
            };
            let mut sm_unregister_fallback = false;
            let mut sm_err: Option<String> = None;

            if sm_avail {
                match macos::sm_unregister_main_app() {
                    Ok(()) => {}
                    Err(SmError::SignatureOrBundleInvalid(detail))
                    | Err(SmError::Unavailable(detail)) => {
                        eprintln!(
                            "[doraemon] SMAppService unregister fallback ({detail}), trying AppleScript"
                        );
                        sm_unregister_fallback = true;
                        if macos::sm_main_app_status() == Some(SmStatus::Enabled) {
                            sm_err = Some(format!("取消 macOS 原生登录项失败: {detail}"));
                        }
                    }
                    Err(SmError::RequiresApproval(detail)) | Err(SmError::Other(detail)) => {
                        sm_err = Some(format!("取消 macOS 登录项失败: {detail}"));
                    }
                }
            }

            if should_disable_applescript(
                sm_avail,
                sm_status_before,
                sm_unregister_fallback,
                applescript_active,
            ) {
                macos::applescript_disable(&item_name)?;
                let _ = db.set_meta_value(MACOS_APPLESCRIPT_ACTIVE_KEY, None);
            }

            if let Some(err) = sm_err {
                return Err(err);
            }
            if sm_avail && macos::sm_main_app_status() == Some(SmStatus::Enabled) {
                return Err("macOS 原生登录项仍处于启用状态，未能关闭".to_string());
            }

            remove_legacy_launch_agent(app)?;
            Ok(())
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = db;
        if enabled {
            enable_via_plugin(app)
        } else {
            disable_via_plugin(app)
        }
    }
}

/// Reconciles legacy LaunchAgents and OS login-item status during app startup.
/// - Migrates legacy `~/Library/LaunchAgents/Doraemon.plist` to native macOS Login Items.
/// - Keeps DB `launch_at_login` aligned when the user modifies Login Items in System Settings.
pub fn reconcile_on_startup(app: &AppHandle, db: &Database, settings: &mut AppSettings) {
    let _guard = lock_settings_sync();
    #[cfg(target_os = "macos")]
    {
        if macos_app_bundle_path().is_none() {
            return;
        }
        if legacy_launch_agent_exists(app) {
            if settings.launch_at_login {
                match set_enabled(app, db, true) {
                    Ok(()) => {
                        eprintln!(
                            "[doraemon] migrated legacy LaunchAgent to macOS Login Item"
                        );
                    }
                    Err(e) => {
                        eprintln!("[doraemon] legacy LaunchAgent migration warning: {e}");
                    }
                }
            } else if let Err(e) = remove_legacy_launch_agent(app) {
                eprintln!("[doraemon] stale LaunchAgent cleanup warning: {e}");
            }
            return;
        }
    }

    if let Some(actual) = is_enabled(app, db) {
        if settings.launch_at_login != actual {
            settings.launch_at_login = actual;
            let _ = db.update_settings(|s| {
                s.launch_at_login = actual;
            });
        }
    }
}

/// Detects whether macOS launched this app as a Login Item (via `SMAppService.mainApp`
/// or System Settings Login Items). Must be called on the main thread during startup
/// (`applicationDidFinishLaunching` / Tauri `.setup()`).
pub fn was_launched_as_login_item() -> bool {
    #[cfg(target_os = "macos")]
    {
        macos::was_launched_as_login_item()
    }
    #[cfg(not(target_os = "macos"))]
    {
        false
    }
}

#[cfg(any(target_os = "macos", test))]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SmStatus {
    NotRegistered,
    Enabled,
    RequiresApproval,
    NotFound,
}

#[cfg(any(target_os = "macos", test))]
impl SmStatus {
    fn from_raw(raw: isize) -> Self {
        match raw {
            0 => Self::NotRegistered,
            1 => Self::Enabled,
            2 => Self::RequiresApproval,
            _ => Self::NotFound,
        }
    }
}

#[cfg(any(target_os = "macos", test))]
#[derive(Debug, Clone, PartialEq, Eq)]
enum SmError {
    Unavailable(String),
    RequiresApproval(String),
    SignatureOrBundleInvalid(String),
    Other(String),
}

#[cfg(target_os = "macos")]
mod macos {
    use super::{SmError, SmStatus};
    use std::ffi::{c_char, c_void, CStr};
    use std::process::Command;

    #[link(name = "objc", kind = "dylib")]
    extern "C" {
        fn objc_getClass(name: *const c_char) -> *mut c_void;
        fn sel_registerName(name: *const c_char) -> *mut c_void;
        fn objc_msgSend();
        fn objc_autoreleasePoolPush() -> *mut c_void;
        fn objc_autoreleasePoolPop(pool: *mut c_void);
    }

    #[link(name = "ServiceManagement", kind = "framework")]
    extern "C" {}

    #[link(name = "Foundation", kind = "framework")]
    extern "C" {}

    #[link(name = "AppKit", kind = "framework")]
    extern "C" {}

    // ServiceManagement error codes from <ServiceManagement/SMErrors.h>
    const K_SM_ERROR_INVALID_SIGNATURE: isize = 3;
    const K_SM_ERROR_TOOL_NOT_VALID: isize = 5;
    const K_SM_ERROR_LAUNCH_DENIED_BY_USER: isize = 11;

    // Apple Event FourCharCodes from <AE/AppleEvents.h> & <AE/AERegistry.h>
    pub(super) const K_AE_OPEN_APPLICATION: u32 = u32::from_be_bytes(*b"oapp");
    pub(super) const KEY_AE_PROP_DATA: u32 = u32::from_be_bytes(*b"prdt");
    pub(super) const KEY_AE_LAUNCHED_AS_LOGIN_ITEM: u32 = u32::from_be_bytes(*b"lgit");

    // User values are always passed in argv, never interpolated into script source.
    const APPLESCRIPT_IS_ENABLED: &str =
        r#"tell application "System Events" to exists login item (item 1 of argv)"#;
    const APPLESCRIPT_ENABLE: &str = r#"tell application "System Events" to make login item at end with properties {name:(item 1 of argv), path:(item 2 of argv), hidden:true}"#;
    const APPLESCRIPT_DISABLE: &str =
        r#"tell application "System Events" to delete login item (item 1 of argv)"#;

    struct AutoreleasePool(*mut c_void);

    impl AutoreleasePool {
        fn new() -> Self {
            Self(unsafe { objc_autoreleasePoolPush() })
        }
    }

    impl Drop for AutoreleasePool {
        fn drop(&mut self) {
            unsafe { objc_autoreleasePoolPop(self.0) };
        }
    }

    fn run_applescript(script: &str, args: &[&str]) -> Result<String, String> {
        let wrapped = format!("on run argv\n{script}\nend run");
        let output = Command::new("/usr/bin/osascript")
            .args(["-e", &wrapped, "--"])
            .args(args)
            .output()
            .map_err(|e| format!("执行 osascript 失败: {e}"))?;
        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
            let detail = if stderr.is_empty() {
                format!("退出码 {}", output.status.code().unwrap_or(-1))
            } else {
                stderr
            };
            return Err(format!("System Events 登录项操作失败: {detail}"));
        }
        Ok(String::from_utf8_lossy(&output.stdout).trim().to_string())
    }

    pub(super) fn applescript_is_enabled(item_name: &str) -> Result<bool, String> {
        let stdout = run_applescript(APPLESCRIPT_IS_ENABLED, &[item_name])?;
        match stdout.as_str() {
            "true" => Ok(true),
            "false" => Ok(false),
            other => Err(format!("无法解析 System Events 返回值: {other}")),
        }
    }

    pub(super) fn applescript_enable(item_name: &str, app_path: &str) -> Result<(), String> {
        if applescript_is_enabled(item_name)? {
            return Ok(());
        }
        run_applescript(APPLESCRIPT_ENABLE, &[item_name, app_path]).map(|_| ())
    }

    pub(super) fn applescript_disable(item_name: &str) -> Result<(), String> {
        if !applescript_is_enabled(item_name)? {
            return Ok(());
        }
        run_applescript(APPLESCRIPT_DISABLE, &[item_name]).map(|_| ())
    }

    pub(super) fn classify_sm_error(
        status: SmStatus,
        domain: &str,
        code: isize,
        description: &str,
    ) -> SmError {
        let detail = if description.trim().is_empty() {
            format!("{domain} code={code}")
        } else {
            format!("{description} ({domain} code={code})")
        };
        if status == SmStatus::RequiresApproval
            || code == K_SM_ERROR_LAUNCH_DENIED_BY_USER
            || (domain == "NSPOSIXErrorDomain" && code == 1)
        {
            return SmError::RequiresApproval(detail);
        }
        if code == K_SM_ERROR_INVALID_SIGNATURE || code == K_SM_ERROR_TOOL_NOT_VALID {
            return SmError::SignatureOrBundleInvalid(detail);
        }
        SmError::Other(detail)
    }

    unsafe fn nsstring_to_rust(ns_str: *mut c_void) -> String {
        if ns_str.is_null() {
            return String::new();
        }
        let sel_utf8 = sel_registerName(c"UTF8String".as_ptr());
        let send_utf8: unsafe extern "C" fn(*mut c_void, *mut c_void) -> *const c_char =
            std::mem::transmute(objc_msgSend as *const ());
        let ptr = send_utf8(ns_str, sel_utf8);
        if ptr.is_null() {
            return String::new();
        }
        CStr::from_ptr(ptr).to_string_lossy().into_owned()
    }

    unsafe fn read_nserror(err: *mut c_void) -> (String, isize, String) {
        if err.is_null() {
            return ("unknown".to_string(), -1, String::new());
        }
        let sel_domain = sel_registerName(c"domain".as_ptr());
        let sel_code = sel_registerName(c"code".as_ptr());
        let sel_desc = sel_registerName(c"localizedDescription".as_ptr());
        let send_ptr: unsafe extern "C" fn(*mut c_void, *mut c_void) -> *mut c_void =
            std::mem::transmute(objc_msgSend as *const ());
        let send_isize: unsafe extern "C" fn(*mut c_void, *mut c_void) -> isize =
            std::mem::transmute(objc_msgSend as *const ());

        let domain = nsstring_to_rust(send_ptr(err, sel_domain));
        let code = send_isize(err, sel_code);
        let desc = nsstring_to_rust(send_ptr(err, sel_desc));
        (domain, code, desc)
    }

    unsafe fn main_app_service_ptr() -> Option<*mut c_void> {
        let cls = objc_getClass(c"SMAppService".as_ptr());
        if cls.is_null() {
            return None;
        }
        let sel = sel_registerName(c"mainAppService".as_ptr());
        let send: unsafe extern "C" fn(*mut c_void, *mut c_void) -> *mut c_void =
            std::mem::transmute(objc_msgSend as *const ());
        let service = send(cls, sel);
        if service.is_null() {
            None
        } else {
            Some(service)
        }
    }

    unsafe fn query_status(service: *mut c_void) -> SmStatus {
        let sel = sel_registerName(c"status".as_ptr());
        let send: unsafe extern "C" fn(*mut c_void, *mut c_void) -> isize =
            std::mem::transmute(objc_msgSend as *const ());
        SmStatus::from_raw(send(service, sel))
    }

    pub(super) fn sm_available() -> bool {
        unsafe { !objc_getClass(c"SMAppService".as_ptr()).is_null() }
    }

    pub(super) fn sm_main_app_status() -> Option<SmStatus> {
        let _pool = AutoreleasePool::new();
        unsafe {
            let service = main_app_service_ptr()?;
            Some(query_status(service))
        }
    }

    pub(super) fn sm_register_main_app() -> Result<(), SmError> {
        let _pool = AutoreleasePool::new();
        unsafe {
            let Some(service) = main_app_service_ptr() else {
                return Err(SmError::Unavailable("SMAppService 不可用".to_string()));
            };
            if query_status(service) == SmStatus::Enabled {
                return Ok(());
            }
            let sel = sel_registerName(c"registerAndReturnError:".as_ptr());
            let send: unsafe extern "C" fn(*mut c_void, *mut c_void, *mut *mut c_void) -> i8 =
                std::mem::transmute(objc_msgSend as *const ());
            let mut err: *mut c_void = std::ptr::null_mut();
            let ok = send(service, sel, &mut err) != 0;
            let status = query_status(service);
            if ok {
                if status == SmStatus::RequiresApproval {
                    return Err(SmError::RequiresApproval("需要用户在系统设置中批准".to_string()));
                }
                return Ok(());
            }
            if status == SmStatus::Enabled {
                return Ok(());
            }
            let (domain, code, desc) = read_nserror(err);
            Err(classify_sm_error(status, &domain, code, &desc))
        }
    }

    pub(super) fn sm_unregister_main_app() -> Result<(), SmError> {
        let _pool = AutoreleasePool::new();
        unsafe {
            let Some(service) = main_app_service_ptr() else {
                return Err(SmError::Unavailable("SMAppService 不可用".to_string()));
            };
            let current = query_status(service);
            if matches!(current, SmStatus::NotRegistered | SmStatus::NotFound) {
                return Ok(());
            }
            let sel = sel_registerName(c"unregisterAndReturnError:".as_ptr());
            let send: unsafe extern "C" fn(*mut c_void, *mut c_void, *mut *mut c_void) -> i8 =
                std::mem::transmute(objc_msgSend as *const ());
            let mut err: *mut c_void = std::ptr::null_mut();
            let ok = send(service, sel, &mut err) != 0;
            let status = query_status(service);
            if ok || matches!(status, SmStatus::NotRegistered | SmStatus::NotFound) {
                return Ok(());
            }
            let (domain, code, desc) = read_nserror(err);
            Err(classify_sm_error(status, &domain, code, &desc))
        }
    }

    pub(super) fn was_launched_as_login_item() -> bool {
        let _pool = AutoreleasePool::new();
        unsafe {
            let send_ptr: unsafe extern "C" fn(*mut c_void, *mut c_void) -> *mut c_void =
                std::mem::transmute(objc_msgSend as *const ());
            let send_u32: unsafe extern "C" fn(*mut c_void, *mut c_void) -> u32 =
                std::mem::transmute(objc_msgSend as *const ());
            let send_param: unsafe extern "C" fn(*mut c_void, *mut c_void, u32) -> *mut c_void =
                std::mem::transmute(objc_msgSend as *const ());

            let mgr_cls = objc_getClass(c"NSAppleEventManager".as_ptr());
            if !mgr_cls.is_null() {
                let mgr = send_ptr(
                    mgr_cls,
                    sel_registerName(c"sharedAppleEventManager".as_ptr()),
                );
                if !mgr.is_null() {
                    let event = send_ptr(mgr, sel_registerName(c"currentAppleEvent".as_ptr()));
                    if !event.is_null() {
                        let event_id = send_u32(event, sel_registerName(c"eventID".as_ptr()));
                        if event_id == K_AE_OPEN_APPLICATION {
                            let prop = send_param(
                                event,
                                sel_registerName(c"paramDescriptorForKeyword:".as_ptr()),
                                KEY_AE_PROP_DATA,
                            );
                            if !prop.is_null() {
                                let code =
                                    send_u32(prop, sel_registerName(c"enumCodeValue".as_ptr()));
                                if code == KEY_AE_LAUNCHED_AS_LOGIN_ITEM {
                                    return true;
                                }
                            }
                        }
                    }
                }
            }

            let app_cls = objc_getClass(c"NSApplication".as_ptr());
            if !app_cls.is_null() {
                let ns_app = send_ptr(
                    app_cls,
                    sel_registerName(c"sharedApplication".as_ptr()),
                );
                if !ns_app.is_null() {
                    let send_bool: unsafe extern "C" fn(*mut c_void, *mut c_void) -> i8 =
                        std::mem::transmute(objc_msgSend as *const ());
                    if send_bool(ns_app, sel_registerName(c"isHidden".as_ptr())) != 0 {
                        return true;
                    }
                }
            }
            false
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extracts_macos_app_bundle_paths_and_names() {
        assert_eq!(
            extract_macos_app_bundle_path(Path::new(
                "/Applications/Doraemon.app/Contents/MacOS/doraemon"
            )),
            Some("/Applications/Doraemon.app".to_string())
        );
        assert_eq!(
            extract_macos_app_bundle_path(Path::new(
                "/Users/alice/Applications/My Doraemon.app/Contents/MacOS/doraemon"
            )),
            Some("/Users/alice/Applications/My Doraemon.app".to_string())
        );
        assert_eq!(
            extract_macos_app_bundle_path(Path::new(
                "/Users/alice/www/doraemon/src-tauri/target/debug/doraemon"
            )),
            None
        );
        assert_eq!(
            macos_login_item_name("/Applications/Doraemon.app", "Fallback"),
            "Doraemon"
        );
        assert_eq!(
            macos_login_item_name("/Users/alice/My Doraemon.app", "Fallback"),
            "My Doraemon"
        );
    }

    #[test]
    fn builds_legacy_launch_agent_plist_path() {
        let home = Path::new("/Users/tester");
        assert_eq!(
            legacy_launch_agent_plist_path_for_home(home, "Doraemon"),
            Some(PathBuf::from(
                "/Users/tester/Library/LaunchAgents/Doraemon.plist"
            ))
        );
        assert_eq!(legacy_launch_agent_plist_path_for_home(home, ""), None);
        assert_eq!(
            legacy_launch_agent_plist_path_for_home(home, "../evil"),
            None
        );
    }

    #[test]
    fn resolves_macos_enabled_state_for_legacy_fallback_and_errors() {
        // Pending legacy plist always keeps autostart enabled so failed migration can retry.
        assert_eq!(
            resolve_macos_enabled_state(true, Some(SmStatus::NotRegistered), false, || Ok(false)),
            Some(true)
        );
        // Native SMAppService enabled short-circuits without touching AppleScript.
        assert_eq!(
            resolve_macos_enabled_state(false, Some(SmStatus::Enabled), false, || {
                panic!("should not query AppleScript")
            }),
            Some(true)
        );
        // Normal SMAppService NotRegistered returns false without triggering AppleScript.
        assert_eq!(
            resolve_macos_enabled_state(false, Some(SmStatus::NotRegistered), false, || {
                panic!("should not query AppleScript")
            }),
            Some(false)
        );
        // Active AppleScript fallback item is queried even when SMAppService reports NotRegistered.
        assert_eq!(
            resolve_macos_enabled_state(false, Some(SmStatus::NotRegistered), true, || Ok(true)),
            Some(true)
        );
        // Automation permission denial on AppleScript query returns None (unknown), not false.
        assert_eq!(
            resolve_macos_enabled_state(false, Some(SmStatus::NotFound), false, || {
                Err("Not authorized to send Apple events to System Events".to_string())
            }),
            None
        );
        assert_eq!(
            resolve_macos_enabled_state(false, None, true, || Err("denied".to_string())),
            None
        );
    }

    #[test]
    fn determines_when_disable_must_clean_applescript() {
        // Normal SMAppService disable skips AppleScript (zero Automation prompts).
        assert!(!should_disable_applescript(
            true,
            Some(SmStatus::Enabled),
            false,
            false
        ));
        // SMAppService NotFound MUST still clean up AppleScript fallback.
        assert!(should_disable_applescript(
            true,
            Some(SmStatus::NotFound),
            false,
            false
        ));
        // Active AppleScript fallback MUST be cleaned even if SMAppService is Enabled or NotRegistered.
        assert!(should_disable_applescript(
            true,
            Some(SmStatus::Enabled),
            false,
            true
        ));
        assert!(should_disable_applescript(
            true,
            Some(SmStatus::NotRegistered),
            false,
            true
        ));
        // macOS 12 (SMAppService unavailable) uses AppleScript.
        assert!(should_disable_applescript(false, None, false, false));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn maps_sm_status_and_errors() {
        assert_eq!(SmStatus::from_raw(0), SmStatus::NotRegistered);
        assert_eq!(SmStatus::from_raw(1), SmStatus::Enabled);
        assert_eq!(SmStatus::from_raw(2), SmStatus::RequiresApproval);
        assert_eq!(SmStatus::from_raw(3), SmStatus::NotFound);

        assert_eq!(macos::K_AE_OPEN_APPLICATION, 0x6f61_7070);
        assert_eq!(macos::KEY_AE_PROP_DATA, 0x7072_6474);
        assert_eq!(macos::KEY_AE_LAUNCHED_AS_LOGIN_ITEM, 0x6c67_6974);

        assert!(matches!(
            macos::classify_sm_error(
                SmStatus::RequiresApproval,
                "SMAppServiceErrorDomain",
                11,
                "Operation not permitted"
            ),
            SmError::RequiresApproval(_)
        ));
        assert!(matches!(
            macos::classify_sm_error(
                SmStatus::NotRegistered,
                "NSPOSIXErrorDomain",
                1,
                "Operation not permitted"
            ),
            SmError::RequiresApproval(_)
        ));
        assert!(matches!(
            macos::classify_sm_error(
                SmStatus::NotFound,
                "SMAppServiceErrorDomain",
                3,
                "Invalid signature"
            ),
            SmError::SignatureOrBundleInvalid(_)
        ));
    }
}
