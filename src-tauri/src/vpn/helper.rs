use crate::models::VpnHelperStatus;

// Bump when helper.zsh / validate.awk / install.sh / bundle-openvpn.zsh change so the UI offers a reinstall.
pub const HELPER_VERSION: &str = "4";
pub const HELPER_LABEL: &str = "com.doraemon.vpn";
pub const HELPER_DIR: &str = "/Library/PrivilegedHelperTools/com.doraemon.vpn";
pub const HELPER_SOCKET: &str = "/var/run/com.doraemon.vpn.sock";
pub const HELPER_OPENVPN: &str = "/Library/PrivilegedHelperTools/com.doraemon.vpn/bin/openvpn";

#[cfg(target_os = "macos")]
const SCRIPT_HELPER_ZSH: &str = include_str!("helper/helper.zsh");
#[cfg(target_os = "macos")]
const SCRIPT_INSTALL_SH: &str = include_str!("helper/install.sh");
#[cfg(target_os = "macos")]
const SCRIPT_UNINSTALL_SH: &str = include_str!("helper/uninstall.sh");
#[cfg(target_os = "macos")]
const SCRIPT_VALIDATE_AWK: &str = include_str!("helper/validate.awk");
#[cfg(target_os = "macos")]
const SCRIPT_BUNDLE_OPENVPN_ZSH: &str = include_str!("helper/bundle-openvpn.zsh");

pub fn shell_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "'\"'\"'"))
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub fn sha256_bytes(data: &[u8]) -> String {
    use sha2::{Digest, Sha256};
    let mut hasher = Sha256::new();
    hasher.update(data);
    hex::encode(hasher.finalize())
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub fn sha256_file(path: &std::path::Path) -> Result<String, String> {
    use sha2::{Digest, Sha256};
    use std::io::Read;
    let meta = std::fs::symlink_metadata(path)
        .map_err(|e| format!("无法读取文件信息 {}: {e}", path.display()))?;
    if meta.file_type().is_symlink() || !meta.file_type().is_file() {
        return Err(format!("拒绝非常规文件或符号链接: {}", path.display()));
    }
    let mut file = std::fs::File::open(path)
        .map_err(|e| format!("无法打开文件 {}: {e}", path.display()))?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 16 * 1024];
    loop {
        let n = file
            .read(&mut buf)
            .map_err(|e| format!("读取文件失败 {}: {e}", path.display()))?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(hex::encode(hasher.finalize()))
}

#[cfg(target_os = "macos")]
pub fn resolve_allowed_source_binary(openvpn_binary: &str) -> Result<std::path::PathBuf, String> {
    const ALLOWED_INPUTS: &[&str] = &[
        "/opt/homebrew/sbin/openvpn",
        "/opt/homebrew/bin/openvpn",
        "/usr/local/sbin/openvpn",
        "/usr/local/bin/openvpn",
    ];
    if !ALLOWED_INPUTS.contains(&openvpn_binary) {
        return Err("不支持的 OpenVPN 二进制路径".to_string());
    }
    let resolved = std::fs::canonicalize(openvpn_binary)
        .map_err(|e| format!("无法解析 OpenVPN 二进制路径: {e}"))?;
    let resolved_str = resolved.to_string_lossy();
    if !(resolved_str.starts_with("/opt/homebrew/")
        || resolved_str.starts_with("/usr/local/")
        || resolved_str.starts_with("/opt/local/"))
    {
        return Err("OpenVPN 解析路径不在允许的白名单目录内".to_string());
    }
    let meta = std::fs::symlink_metadata(&resolved)
        .map_err(|e| format!("无法读取 OpenVPN 二进制属性: {e}"))?;
    if meta.file_type().is_symlink() || !meta.file_type().is_file() {
        return Err("OpenVPN 解析目标必须为常规文件".to_string());
    }
    Ok(resolved)
}

pub fn helper_status() -> VpnHelperStatus {
    #[cfg(target_os = "macos")]
    {
        use std::os::unix::fs::FileTypeExt;
        let socket_ok = std::fs::metadata(HELPER_SOCKET)
            .map(|m| m.file_type().is_socket())
            .unwrap_or(false);
        let version = std::fs::read_to_string(format!("{HELPER_DIR}/VERSION"))
            .ok()
            .map(|v| v.trim().to_string())
            .filter(|v| !v.is_empty());
        let installed = socket_ok && version.is_some();
        let current = if installed { version } else { None };
        let outdated = installed && current.as_deref() != Some(HELPER_VERSION);
        VpnHelperStatus {
            installed,
            version: current,
            outdated,
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        VpnHelperStatus {
            installed: false,
            version: None,
            outdated: false,
        }
    }
}

#[cfg(target_os = "macos")]
struct TempScriptsDir(std::path::PathBuf);

#[cfg(target_os = "macos")]
impl Drop for TempScriptsDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

#[cfg(target_os = "macos")]
struct MaterializedScripts {
    dir: TempScriptsDir,
    digests: Vec<(&'static str, String)>,
}

#[cfg(target_os = "macos")]
fn materialize_helper_scripts() -> Result<MaterializedScripts, String> {
    use std::io::Write;
    use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};

    let base_tmp = std::fs::canonicalize(std::env::temp_dir())
        .unwrap_or_else(|_| std::env::temp_dir());
    let short_id = uuid::Uuid::new_v4().simple().to_string();
    let dir = base_tmp.join(format!("doraemon-vpn-helper-{}", &short_id[..12]));
    std::fs::DirBuilder::new()
        .mode(0o700)
        .create(&dir)
        .map_err(|e| format!("创建临时脚本目录失败: {e}"))?;
    let guard = TempScriptsDir(dir.clone());
    let files = [
        ("helper.zsh", SCRIPT_HELPER_ZSH),
        ("install.sh", SCRIPT_INSTALL_SH),
        ("uninstall.sh", SCRIPT_UNINSTALL_SH),
        ("validate.awk", SCRIPT_VALIDATE_AWK),
        ("bundle-openvpn.zsh", SCRIPT_BUNDLE_OPENVPN_ZSH),
    ];
    let mut digests = Vec::with_capacity(files.len());
    for (name, content) in files {
        let path = dir.join(name);
        let mut f = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&path)
            .map_err(|e| format!("创建脚本 {name} 失败: {e}"))?;
        f.write_all(content.as_bytes())
            .map_err(|e| format!("写入脚本 {name} 失败: {e}"))?;
        f.sync_all()
            .map_err(|e| format!("刷新脚本 {name} 失败: {e}"))?;
        digests.push((name, sha256_bytes(content.as_bytes())));
    }
    Ok(MaterializedScripts {
        dir: guard,
        digests,
    })
}

#[cfg(target_os = "macos")]
fn build_copy_and_verify_step(src_path: &str, name: &str, expected_sha: &str, uid: u32) -> String {
    let q_src = shell_quote(src_path);
    let q_name = shell_quote(name);
    let q_sha = shell_quote(expected_sha);
    format!(
        "[ ! -L {q_src} ] && [ -f {q_src} ] && [ \"$(/usr/bin/stat -f %u -- {q_src})\" = \"{uid}\" ] || {{ echo '临时脚本 {name} 属性校验失败' >&2; exit 1; }}; \
/bin/cp -- {q_src} \"$rdir/\"{q_name} || exit 1; \
/bin/chmod 600 \"$rdir/\"{q_name}; \
[ \"$(/usr/bin/shasum -a 256 -- \"$rdir/\"{q_name} | /usr/bin/awk '{{print $1}}')\" = {q_sha} ] || {{ echo '临时脚本 {name} SHA-256 校验失败，可能已被篡改' >&2; exit 1; }}"
    )
}

#[cfg(target_os = "macos")]
fn build_install_command(
    scripts_dir: &std::path::Path,
    digests: &[(&str, String)],
    uid: u32,
    openvpn_binary: &str,
    resolved_binary: &std::path::Path,
    expected_bin_sha: &str,
) -> String {
    let mut parts = vec![
        "umask 077".to_string(),
        "/bin/mkdir -p -m 755 /Library/PrivilegedHelperTools".to_string(),
        "rdir=$(/usr/bin/mktemp -d /Library/PrivilegedHelperTools/.doraemon-setup.XXXXXX) || { echo '无法创建 root 临时目录' >&2; exit 1; }".to_string(),
        "trap '/bin/rm -rf -- \"$rdir\"' EXIT".to_string(),
        "/bin/chmod 700 \"$rdir\"".to_string(),
    ];
    for (name, sha) in digests {
        let src = scripts_dir.join(name);
        parts.push(build_copy_and_verify_step(
            &src.to_string_lossy(),
            name,
            sha,
            uid,
        ));
    }
    let q_resolved = shell_quote(&resolved_binary.to_string_lossy());
    let q_bin_sha = shell_quote(expected_bin_sha);
    parts.push(format!(
        "[ ! -L {q_resolved} ] && [ -f {q_resolved} ] && [ \"$(/usr/bin/shasum -a 256 -- {q_resolved} | /usr/bin/awk '{{print $1}}')\" = {q_bin_sha} ] || {{ echo 'OpenVPN 二进制 SHA-256 校验失败，可能已被篡改' >&2; exit 1; }}"
    ));
    parts.push(format!(
        "/bin/zsh -f \"$rdir/install.sh\" {uid} {} {} {q_bin_sha}",
        shell_quote(openvpn_binary),
        HELPER_VERSION
    ));
    parts.join("; ")
}

#[cfg(target_os = "macos")]
fn build_uninstall_command(uninstall_path: &std::path::Path, expected_sha: &str, uid: u32) -> String {
    let verify = build_copy_and_verify_step(
        &uninstall_path.to_string_lossy(),
        "uninstall.sh",
        expected_sha,
        uid,
    );
    format!(
        "umask 077; rdir=$(/usr/bin/mktemp -d /private/var/run/doraemon-vpn-uninstall.XXXXXX) || {{ echo '无法创建 root 临时目录' >&2; exit 1; }}; trap '/bin/rm -rf -- \"$rdir\"' EXIT; /bin/chmod 700 \"$rdir\"; {verify}; /bin/zsh -f \"$rdir/uninstall.sh\""
    )
}

#[cfg(target_os = "macos")]
const PRIVILEGED_CMD_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(120);

#[cfg(target_os = "macos")]
pub async fn run_privileged_command(command: &str) -> Result<(), String> {
    use std::process::Stdio;
    use tokio::io::AsyncWriteExt;

    let escaped = serde_json::to_string(command).map_err(|e| e.to_string())?;
    let script = format!("do shell script {escaped} with administrator privileges\n");

    let mut child = tokio::process::Command::new("/usr/bin/osascript")
        .arg("-")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .map_err(|e| format!("无法启动管理员授权提示: {e}"))?;

    if let Some(mut stdin) = child.stdin.take() {
        let _ = stdin.write_all(script.as_bytes()).await;
        let _ = stdin.shutdown().await;
    }

    let output = tokio::time::timeout(PRIVILEGED_CMD_TIMEOUT, child.wait_with_output())
        .await
        .map_err(|_| "等待管理员授权超时（120 秒）".to_string())?
        .map_err(|e| format!("等待管理员授权失败: {e}"))?;

    if output.status.success() {
        return Ok(());
    }

    let mut combined = String::new();
    combined.push_str(&String::from_utf8_lossy(&output.stdout));
    combined.push_str(&String::from_utf8_lossy(&output.stderr));
    let trimmed = combined.trim();
    if trimmed.contains("-128")
        || trimmed.contains("User canceled")
        || trimmed.contains("用户已取消")
    {
        return Err("已取消管理员授权".to_string());
    }
    let cleaned = match trimmed.rfind("execution error: ") {
        Some(idx) => &trimmed[idx + "execution error: ".len()..],
        None => trimmed,
    };
    let tail: String = cleaned
        .chars()
        .rev()
        .take(2000)
        .collect::<String>()
        .chars()
        .rev()
        .collect();
    Err(if tail.is_empty() {
        "操作失败".to_string()
    } else {
        tail
    })
}

#[cfg(target_os = "macos")]
extern "C" {
    fn getuid() -> u32;
}

pub async fn install_helper(openvpn_binary: &str) -> Result<VpnHelperStatus, String> {
    #[cfg(target_os = "macos")]
    {
        let bin_owned = openvpn_binary.to_string();
        let (scripts, cmd) = tokio::task::spawn_blocking(move || -> Result<_, String> {
            let resolved_bin = resolve_allowed_source_binary(&bin_owned)?;
            let expected_bin_sha = sha256_file(&resolved_bin)?;
            let scripts = materialize_helper_scripts()?;
            let uid = unsafe { getuid() };
            let cmd = build_install_command(
                &scripts.dir.0,
                &scripts.digests,
                uid,
                &bin_owned,
                &resolved_bin,
                &expected_bin_sha,
            );
            Ok((scripts, cmd))
        })
        .await
        .map_err(|e| format!("准备 VPN 服务安装脚本失败: {e}"))??;
        let run_res = run_privileged_command(&cmd).await;
        // Keep `scripts` TempScriptsDir alive across privileged command execution, then clean up off-thread.
        let _ = tokio::task::spawn_blocking(move || drop(scripts)).await;
        run_res?;
        tokio::task::spawn_blocking(helper_status)
            .await
            .map_err(|e| format!("读取 VPN 服务状态失败: {e}"))
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = openvpn_binary;
        Err("VPN 服务仅支持 macOS".to_string())
    }
}

pub async fn uninstall_helper() -> Result<VpnHelperStatus, String> {
    #[cfg(target_os = "macos")]
    {
        let (scripts, cmd) = tokio::task::spawn_blocking(|| -> Result<_, String> {
            let scripts = materialize_helper_scripts()?;
            let uninstall_path = scripts.dir.0.join("uninstall.sh");
            let expected_sha = scripts
                .digests
                .iter()
                .find(|(name, _)| *name == "uninstall.sh")
                .map(|(_, sha)| sha.as_str())
                .ok_or_else(|| "缺少 uninstall.sh 摘要".to_string())?;
            let uid = unsafe { getuid() };
            let cmd = build_uninstall_command(&uninstall_path, expected_sha, uid);
            Ok((scripts, cmd))
        })
        .await
        .map_err(|e| format!("准备 VPN 服务卸载脚本失败: {e}"))??;
        let run_res = run_privileged_command(&cmd).await;
        let _ = tokio::task::spawn_blocking(move || drop(scripts)).await;
        run_res?;
        tokio::task::spawn_blocking(helper_status)
            .await
            .map_err(|e| format!("读取 VPN 服务状态失败: {e}"))
    }
    #[cfg(not(target_os = "macos"))]
    {
        Err("VPN 服务仅支持 macOS".to_string())
    }
}

#[cfg(all(test, target_os = "macos"))]
mod tests {
    use super::*;

    #[test]
    fn privileged_install_and_uninstall_commands_verify_sha256_and_pass_sh_syntax() {
        let scripts = materialize_helper_scripts().unwrap();
        let fake_sha = "a".repeat(64);
        let install_cmd = build_install_command(
            &scripts.dir.0,
            &scripts.digests,
            501,
            "/opt/homebrew/sbin/openvpn",
            std::path::Path::new("/opt/homebrew/Cellar/openvpn/2.6.12/sbin/openvpn"),
            &fake_sha,
        );
        assert!(install_cmd.contains("[ ! -L "));
        assert!(install_cmd.contains("shasum -a 256"));
        assert!(install_cmd.contains("stat -f %u"));
        assert!(install_cmd.contains(&fake_sha));
        assert!(install_cmd.contains("mktemp -d /Library/PrivilegedHelperTools/.doraemon-setup."));

        let uninstall_sha = &scripts
            .digests
            .iter()
            .find(|(n, _)| *n == "uninstall.sh")
            .unwrap()
            .1;
        let uninstall_cmd =
            build_uninstall_command(&scripts.dir.0.join("uninstall.sh"), uninstall_sha, 501);
        assert!(uninstall_cmd.contains("[ ! -L "));
        assert!(uninstall_cmd.contains("shasum -a 256"));
        assert!(uninstall_cmd.contains(uninstall_sha));

        for (label, cmd) in [("install", install_cmd), ("uninstall", uninstall_cmd)] {
            let st = std::process::Command::new("/bin/sh")
                .args(["-n", "-c", &cmd])
                .status()
                .unwrap();
            assert!(st.success(), "/bin/sh -n failed for {label}");
        }
    }
}
