use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine;
use ring::aead::{Aad, LessSafeKey, Nonce, UnboundKey, AES_256_GCM};
use ring::rand::{SecureRandom, SystemRandom};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::Path;
use std::sync::{Mutex, OnceLock};

const LOCAL_SECRET_PREFIX: &str = "enc:local:";
const KEY_FILENAME: &str = ".doraemon-vpn.key";
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
const KEYCHAIN_ACCOUNT: &str = "vpn_master_key";
const NONCE_LEN: usize = 12;
const TAG_LEN: usize = 16;

static KEY_LOCK: OnceLock<Mutex<()>> = OnceLock::new();

fn zeroize_bytes(buf: &mut [u8]) {
    for b in buf.iter_mut() {
        // SAFETY: `b` points to an initialized mutable byte owned by `buf`.
        unsafe { std::ptr::write_volatile(b, 0) };
    }
    std::sync::atomic::compiler_fence(std::sync::atomic::Ordering::SeqCst);
}

fn zeroize_string(s: &mut String) {
    // SAFETY: Overwriting bytes with 0x00 keeps the buffer valid UTF-8.
    unsafe { zeroize_bytes(s.as_bytes_mut()) };
    s.clear();
}

struct ZeroizingKey([u8; 32]);

impl Drop for ZeroizingKey {
    fn drop(&mut self) {
        zeroize_bytes(&mut self.0);
    }
}

fn set_private_file_mode(path: &Path) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o600));
    }
    #[cfg(not(unix))]
    {
        let _ = path;
    }
}

fn secure_remove_file(path: &Path) {
    if let Ok(meta) = fs::symlink_metadata(path) {
        if meta.file_type().is_file() {
            let len = meta.len().min(4096) as usize;
            if len > 0 {
                if let Ok(mut f) = OpenOptions::new().write(true).open(path) {
                    let zeros = vec![0u8; len];
                    let _ = f.write_all(&zeros);
                    let _ = f.sync_all();
                }
            }
        }
    }
    let _ = fs::remove_file(path);
}

fn parse_key_material(raw: &[u8]) -> Option<[u8; 32]> {
    if raw.len() == 32 {
        let mut out = [0u8; 32];
        out.copy_from_slice(raw);
        return Some(out);
    }
    let text = std::str::from_utf8(raw).ok()?.trim();
    if text.len() != 64 {
        return None;
    }
    let mut decoded = hex::decode(text).ok()?;
    if decoded.len() != 32 {
        zeroize_bytes(&mut decoded);
        return None;
    }
    let mut out = [0u8; 32];
    out.copy_from_slice(&decoded);
    zeroize_bytes(&mut decoded);
    Some(out)
}

// shortcut: 非 macOS 平台或系统钥匙串不可用时，VPN 主密钥回退为数据目录内 0600 原子落盘文件；
//           后续可接入 Windows DPAPI / Linux Secret Service (libsecret)。
fn write_key_file_atomic(data_dir: &Path, key: &[u8; 32]) -> Result<(), String> {
    fs::create_dir_all(data_dir).map_err(|e| format!("创建数据目录失败: {e}"))?;
    let key_path = data_dir.join(KEY_FILENAME);
    if let Ok(meta) = fs::symlink_metadata(&key_path) {
        if meta.file_type().is_symlink() {
            return Err("本地 VPN 密钥路径不能为符号链接".to_string());
        }
    }
    let tmp_path = data_dir.join(format!(
        ".doraemon-vpn.key.tmp.{}",
        uuid::Uuid::new_v4().simple()
    ));

    let mut opts = OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }

    let mut encoded = hex::encode(key);
    let res = (|| -> Result<(), String> {
        let mut f = opts
            .open(&tmp_path)
            .map_err(|e| format!("创建本地 VPN 密钥临时文件失败: {e}"))?;
        f.write_all(encoded.as_bytes())
            .map_err(|e| format!("写入本地 VPN 密钥失败: {e}"))?;
        f.sync_all()
            .map_err(|e| format!("刷新本地 VPN 密钥失败: {e}"))?;
        set_private_file_mode(&tmp_path);
        drop(f);
        fs::rename(&tmp_path, &key_path)
            .map_err(|e| format!("原子写入本地 VPN 密钥失败: {e}"))?;
        set_private_file_mode(&key_path);
        Ok(())
    })();
    zeroize_string(&mut encoded);
    if res.is_err() {
        secure_remove_file(&tmp_path);
    }
    res
}

const ERR_SEC_DUPLICATE_ITEM: i32 = -25299;

enum KeyLookup {
    Found(String),
    NotFound,
    Error(i32),
}

fn load_or_create_key_with<E, G, S>(
    data_dir: &Path,
    create_if_missing: bool,
    use_keychain: bool,
    kc_exists: E,
    kc_get: G,
    kc_add: S,
) -> Result<ZeroizingKey, String>
where
    E: Fn() -> bool,
    G: Fn() -> KeyLookup,
    S: Fn(&str) -> Result<(), i32>,
{
    let _guard = KEY_LOCK
        .get_or_init(|| Mutex::new(()))
        .lock()
        .map_err(|e| e.to_string())?;

    if use_keychain {
        match kc_get() {
            KeyLookup::Found(mut raw) => {
                let parsed = parse_key_material(raw.as_bytes());
                zeroize_string(&mut raw);
                let key = parsed
                    .ok_or_else(|| "系统钥匙串中的 VPN 密钥格式损坏，无法解密凭据".to_string())?;
                return Ok(ZeroizingKey(key));
            }
            KeyLookup::NotFound => {}
            KeyLookup::Error(status) => {
                // Fail closed so a locked/denied Keychain never causes key overwrite or split-brain file creation.
                return Err(format!(
                    "访问系统钥匙串失败 (OSStatus {status})，请先解锁钥匙串或允许访问后重试"
                ));
            }
        }
    }

    let key_path = data_dir.join(KEY_FILENAME);
    match fs::symlink_metadata(&key_path) {
        Ok(meta) => {
            if meta.file_type().is_symlink() || !meta.file_type().is_file() {
                return Err("本地 VPN 密钥路径必须为常规文件".to_string());
            }
            let mut raw = fs::read(&key_path).map_err(|e| format!("读取本地 VPN 密钥失败: {e}"))?;
            let parsed = parse_key_material(&raw);
            zeroize_bytes(&mut raw);
            let key = parsed
                .ok_or_else(|| "本地密钥文件格式损坏，无法解密凭据".to_string())?;
            let wrapped = ZeroizingKey(key);
            if use_keychain {
                let mut hex_key = hex::encode(wrapped.0);
                let stored = kc_add(&hex_key).is_ok();
                let verified = if stored {
                    match kc_get() {
                        KeyLookup::Found(mut check_raw) => {
                            let same = parse_key_material(check_raw.as_bytes())
                                .map(|k| k == wrapped.0)
                                .unwrap_or(false);
                            zeroize_string(&mut check_raw);
                            same
                        }
                        _ => false,
                    }
                } else {
                    false
                };
                zeroize_string(&mut hex_key);
                if verified {
                    secure_remove_file(&key_path);
                } else {
                    set_private_file_mode(&key_path);
                }
            } else {
                set_private_file_mode(&key_path);
            }
            return Ok(wrapped);
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(format!("读取本地 VPN 密钥信息失败: {e}")),
    }

    // In local mode (self-signed/ad-hoc macOS builds without Apple TeamIdentifier),
    // rescue a legacy Keychain master key once into the `0600` local file if one exists.
    // Metadata-only `kc_exists()` never prompts when no legacy item is present.
    if !use_keychain && kc_exists() {
        match kc_get() {
            KeyLookup::Found(mut raw) => {
                let parsed = parse_key_material(raw.as_bytes());
                zeroize_string(&mut raw);
                let key = parsed
                    .ok_or_else(|| "系统钥匙串中的 VPN 密钥格式损坏，无法解密凭据".to_string())?;
                write_key_file_atomic(data_dir, &key)?;
                return Ok(ZeroizingKey(key));
            }
            KeyLookup::NotFound => {}
            KeyLookup::Error(status) => {
                // Fail closed so existing encrypted VPN profiles are never orphaned by generating a different key.
                return Err(format!(
                    "检测到旧版钥匙串中的 VPN 主密钥但无法读取 (OSStatus {status})，请允许一次访问以自动迁移到本地，或在「钥匙串访问」中删除 com.doraemon.toolbox/vpn_master_key 后重新导入 VPN 配置"
                ));
            }
        }
    }

    if !create_if_missing {
        return Err("本地密钥不存在，无法解密凭据".to_string());
    }

    let mut key = ZeroizingKey([0u8; 32]);
    SystemRandom::new()
        .fill(&mut key.0)
        .map_err(|_| "生成随机加密密钥失败".to_string())?;

    if use_keychain {
        let mut hex_key = hex::encode(key.0);
        let add_res = kc_add(&hex_key);
        zeroize_string(&mut hex_key);
        match add_res {
            Ok(()) => return Ok(key),
            Err(ERR_SEC_DUPLICATE_ITEM) => {
                // Another writer just added the master key; never overwrite or create a split-brain file.
                return match kc_get() {
                    KeyLookup::Found(mut raw) => {
                        let parsed = parse_key_material(raw.as_bytes());
                        zeroize_string(&mut raw);
                        parsed.map(ZeroizingKey).ok_or_else(|| {
                            "系统钥匙串中的 VPN 密钥格式损坏，无法解密凭据".to_string()
                        })
                    }
                    KeyLookup::Error(status) => Err(format!(
                        "系统钥匙串中已存在 VPN 密钥但无法读取 (OSStatus {status})"
                    )),
                    KeyLookup::NotFound => {
                        Err("系统钥匙串中已存在 VPN 密钥但读取结果不一致，请重试".to_string())
                    }
                };
            }
            Err(_) => {}
        }
    }

    write_key_file_atomic(data_dir, &key.0)?;
    Ok(key)
}

fn load_or_create_key(data_dir: &Path, create_if_missing: bool) -> Result<ZeroizingKey, String> {
    #[cfg(target_os = "macos")]
    {
        let use_keychain = crate::db::should_use_keychain();
        load_or_create_key_with(
            data_dir,
            create_if_missing,
            use_keychain,
            || crate::db::keychain_exists(crate::db::KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT),
            || match crate::db::keychain_get_checked(crate::db::KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT)
            {
                crate::db::KeychainLookup::Found(v) => KeyLookup::Found(v),
                crate::db::KeychainLookup::NotFound => KeyLookup::NotFound,
                crate::db::KeychainLookup::Error(s) => KeyLookup::Error(s),
            },
            |secret| {
                crate::db::keychain_add_new(crate::db::KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT, secret)
            },
        )
    }
    #[cfg(not(target_os = "macos"))]
    {
        load_or_create_key_with(
            data_dir,
            create_if_missing,
            false,
            || false,
            || KeyLookup::NotFound,
            |_| Err(-1),
        )
    }
}

fn encrypt_local_inner(
    data_dir: &Path,
    plaintext: &str,
    use_keychain: bool,
) -> Result<String, String> {
    if plaintext.is_empty() {
        return Ok(String::new());
    }
    let key_bytes = if use_keychain {
        load_or_create_key(data_dir, true)?
    } else {
        load_or_create_key_with(
            data_dir,
            true,
            false,
            || false,
            || KeyLookup::NotFound,
            |_| Err(-1),
        )?
    };
    let unbound = UnboundKey::new(&AES_256_GCM, &key_bytes.0)
        .map_err(|_| "初始化加密密钥失败".to_string())?;
    let key = LessSafeKey::new(unbound);

    let mut nonce_bytes = [0u8; NONCE_LEN];
    SystemRandom::new()
        .fill(&mut nonce_bytes)
        .map_err(|_| "生成加密随机数失败".to_string())?;
    let nonce = Nonce::assume_unique_for_key(nonce_bytes);

    let mut in_out = plaintext.as_bytes().to_vec();
    let tag_res = key.seal_in_place_separate_tag(nonce, Aad::empty(), &mut in_out);
    let tag = match tag_res {
        Ok(t) => t,
        Err(_) => {
            zeroize_bytes(&mut in_out);
            return Err("本地安全存储加密失败".to_string());
        }
    };

    let mut payload = Vec::with_capacity(NONCE_LEN + TAG_LEN + in_out.len());
    payload.extend_from_slice(&nonce_bytes);
    payload.extend_from_slice(tag.as_ref());
    payload.extend_from_slice(&in_out);
    zeroize_bytes(&mut in_out);
    Ok(format!("{LOCAL_SECRET_PREFIX}{}", B64.encode(payload)))
}

fn decrypt_local_inner(
    data_dir: &Path,
    ciphertext: &str,
    use_keychain: bool,
) -> Result<String, String> {
    let encoded = ciphertext
        .strip_prefix(LOCAL_SECRET_PREFIX)
        .ok_or_else(|| "无效的本地密文格式".to_string())?;
    let key_bytes = if use_keychain {
        load_or_create_key(data_dir, false)?
    } else {
        load_or_create_key_with(
            data_dir,
            false,
            false,
            || false,
            || KeyLookup::NotFound,
            |_| Err(-1),
        )?
    };
    let payload = B64
        .decode(encoded)
        .map_err(|_| "本地密文数据解码失败".to_string())?;
    if payload.len() < NONCE_LEN + TAG_LEN {
        return Err("本地密文数据不完整".to_string());
    }
    let (nonce_slice, rest) = payload.split_at(NONCE_LEN);
    let (tag_slice, ct_slice) = rest.split_at(TAG_LEN);

    let mut nonce_bytes = [0u8; NONCE_LEN];
    nonce_bytes.copy_from_slice(nonce_slice);
    let nonce = Nonce::assume_unique_for_key(nonce_bytes);

    let unbound = UnboundKey::new(&AES_256_GCM, &key_bytes.0)
        .map_err(|_| "初始化解密密钥失败".to_string())?;
    let key = LessSafeKey::new(unbound);

    let mut combined = Vec::with_capacity(ct_slice.len() + TAG_LEN);
    combined.extend_from_slice(ct_slice);
    combined.extend_from_slice(tag_slice);

    let plain_len = match key.open_in_place(nonce, Aad::empty(), &mut combined) {
        Ok(plain) => plain.len(),
        Err(_) => {
            zeroize_bytes(&mut combined);
            return Err("VPN 凭据解密失败，请移除并重新导入 VPN 配置".to_string());
        }
    };
    let result = String::from_utf8(combined[..plain_len].to_vec())
        .map_err(|_| "VPN 凭据解码失败，请移除并重新导入 VPN 配置".to_string());
    zeroize_bytes(&mut combined);
    result
}

/// Encrypts plaintext using AES-256-GCM backed by macOS Keychain (or atomic `0600` local fallback).
pub fn encrypt_local(data_dir: &Path, plaintext: &str) -> Result<String, String> {
    encrypt_local_inner(data_dir, plaintext, true)
}

/// Decrypts an `enc:local:` AES-256-GCM ciphertext produced by `encrypt_local`.
pub fn decrypt_local(data_dir: &Path, ciphertext: &str) -> Result<String, String> {
    decrypt_local_inner(data_dir, ciphertext, true)
}

#[cfg(test)]
pub(crate) fn encrypt_local_file_only(data_dir: &Path, plaintext: &str) -> Result<String, String> {
    encrypt_local_inner(data_dir, plaintext, false)
}

#[cfg(test)]
pub(crate) fn decrypt_local_file_only(data_dir: &Path, ciphertext: &str) -> Result<String, String> {
    decrypt_local_inner(data_dir, ciphertext, false)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;

    #[test]
    fn migrates_legacy_key_file_to_keychain_and_deletes_file() {
        let dir = std::env::temp_dir().join(format!("doraemon-vpn-mig-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let legacy_hex = "11".repeat(32);
        let key_path = dir.join(KEY_FILENAME);
        fs::write(&key_path, &legacy_hex).unwrap();

        let store: RefCell<Option<String>> = RefCell::new(None);
        let loaded = load_or_create_key_with(
            &dir,
            false,
            true,
            || store.borrow().is_some(),
            || match store.borrow().clone() {
                Some(v) => KeyLookup::Found(v),
                None => KeyLookup::NotFound,
            },
            |s| {
                if store.borrow().is_some() {
                    return Err(ERR_SEC_DUPLICATE_ITEM);
                }
                *store.borrow_mut() = Some(s.to_string());
                Ok(())
            },
        )
        .unwrap();
        assert_eq!(loaded.0, [0x11u8; 32]);
        assert_eq!(store.borrow().as_deref(), Some(legacy_hex.as_str()));
        assert!(!key_path.exists(), "legacy key file should be removed after migration");

        // Subsequent load reads from Keychain even with empty directory.
        let reloaded = load_or_create_key_with(
            &dir,
            false,
            true,
            || store.borrow().is_some(),
            || match store.borrow().clone() {
                Some(v) => KeyLookup::Found(v),
                None => KeyLookup::NotFound,
            },
            |_| panic!("should not overwrite existing keychain key"),
        )
        .unwrap();
        assert_eq!(reloaded.0, [0x11u8; 32]);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn falls_back_to_atomic_0600_file_when_keychain_unavailable() {
        let dir = std::env::temp_dir().join(format!("doraemon-vpn-fb-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();

        let created = load_or_create_key_with(
            &dir,
            true,
            true,
            || false,
            || KeyLookup::NotFound,
            |_| Err(-25308),
        )
        .unwrap();
        let key_path = dir.join(KEY_FILENAME);
        assert!(key_path.exists());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(&key_path).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
        }
        // No leftover temp files.
        let entries: Vec<_> = fs::read_dir(&dir)
            .unwrap()
            .filter_map(Result::ok)
            .collect();
        assert_eq!(entries.len(), 1);

        let reloaded = load_or_create_key_with(
            &dir,
            false,
            false,
            || panic!("must not query keychain when local file exists"),
            || panic!("must not read keychain when local file exists"),
            |_| Err(-1),
        )
        .unwrap();
        assert_eq!(created.0, reloaded.0);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn fails_closed_on_keychain_error_and_duplicate_item() {
        let dir = std::env::temp_dir().join(format!("doraemon-vpn-err-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let key_path = dir.join(KEY_FILENAME);

        // Locked/denied Keychain error must neither call kc_add nor write a split-brain key file.
        let err = load_or_create_key_with(
            &dir,
            true,
            true,
            || true,
            || KeyLookup::Error(-25293),
            |_| panic!("must not write keychain when lookup errored"),
        );
        assert!(err.is_err());
        assert!(!key_path.exists());

        // Duplicate item on SecItemAdd must fail closed instead of creating a local file.
        let dup_err = load_or_create_key_with(
            &dir,
            true,
            true,
            || false,
            || KeyLookup::NotFound,
            |_| Err(ERR_SEC_DUPLICATE_ITEM),
        );
        assert!(dup_err.is_err());
        assert!(!key_path.exists());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn local_mode_migrates_legacy_keychain_key_once_and_never_touches_keychain_again() {
        let dir = std::env::temp_dir().join(format!("doraemon-vpn-loc-mig-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let legacy_hex = "22".repeat(32);

        let loaded = load_or_create_key_with(
            &dir,
            false,
            false,
            || true,
            || KeyLookup::Found(legacy_hex.clone()),
            |_| panic!("must not write to keychain in local mode"),
        )
        .unwrap();
        assert_eq!(loaded.0, [0x22u8; 32]);

        let key_path = dir.join(KEY_FILENAME);
        assert!(key_path.exists(), "migrated key should be written to local 0600 file");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(&key_path).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
        }

        // Subsequent reads serve directly from `.doraemon-vpn.key` without touching Keychain.
        let reloaded = load_or_create_key_with(
            &dir,
            false,
            false,
            || panic!("kc_exists must not be called once local file exists"),
            || panic!("kc_get must not be called once local file exists"),
            |_| panic!("kc_add must not be called in local mode"),
        )
        .unwrap();
        assert_eq!(reloaded.0, [0x22u8; 32]);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn local_mode_fails_closed_if_legacy_keychain_key_exists_but_read_is_denied() {
        let dir = std::env::temp_dir().join(format!("doraemon-vpn-loc-deny-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let key_path = dir.join(KEY_FILENAME);

        let res = load_or_create_key_with(
            &dir,
            true,
            false,
            || true,
            || KeyLookup::Error(-128),
            |_| panic!("kc_add must not be called in local mode"),
        );
        assert!(res.is_err());
        assert!(!key_path.exists(), "must not generate a conflicting local key when legacy Keychain key cannot be read");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn zeroize_bytes_clears_buffer() {
        let mut buf = [0xAAu8; 32];
        zeroize_bytes(&mut buf);
        assert_eq!(buf, [0u8; 32]);
    }
}
