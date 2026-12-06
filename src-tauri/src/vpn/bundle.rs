use crate::models::VpnFile;
use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};

pub const MAX_FILE_BYTES: usize = 1024 * 1024;
pub const MAX_TOTAL_BYTES: usize = 4 * MAX_FILE_BYTES;
pub const MAX_FILE_COUNT: usize = 20;
pub const VIRTUAL_PROFILE_PREFIX: &str = "/run/doraemon/profile/";

const FILE_OPTIONS: &[&str] = &[
    "ca",
    "cert",
    "key",
    "tls-auth",
    "tls-crypt",
    "tls-crypt-v2",
    "pkcs12",
    "extra-certs",
];

// Only networking/TLS client options are accepted. Imported profiles cannot run
// programs, load plugins, include other configs, or choose output/control files.
const OPTIONS: &[&str] = &[
    "client",
    "tls-client",
    "dev",
    "dev-type",
    "proto",
    "remote",
    "remote-random",
    "remote-random-hostname",
    "resolv-retry",
    "nobind",
    "persist-key",
    "persist-tun",
    "remote-cert-tls",
    "verify-x509-name",
    "peer-fingerprint",
    "cipher",
    "data-ciphers",
    "data-ciphers-fallback",
    "auth",
    "auth-nocache",
    "auth-retry",
    "auth-user-pass",
    "tls-version-min",
    "tls-version-max",
    "tls-cipher",
    "tls-ciphersuites",
    "key-direction",
    "reneg-sec",
    "connect-retry",
    "connect-retry-max",
    "connect-timeout",
    "server-poll-timeout",
    "float",
    "keepalive",
    "ping",
    "ping-restart",
    "ping-exit",
    "explicit-exit-notify",
    "tun-mtu",
    "mssfix",
    "fragment",
    "sndbuf",
    "rcvbuf",
    "fast-io",
    "tcp-nodelay",
    "comp-lzo",
    "compress",
    "allow-compression",
    "pull",
    "pull-filter",
    "route",
    "route-ipv6",
    "route-nopull",
    "route-delay",
    "route-metric",
    "redirect-gateway",
    "redirect-private",
    "dhcp-option",
    "verb",
    "mute",
    "setenv",
    "push-peer-info",
    "topology",
    "ifconfig",
    "ifconfig-ipv6",
    "inactive",
    "hand-window",
    "tran-window",
    "replay-window",
    "mute-replay-warnings",
    "auth-token-user",
];

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VpnBundle {
    pub files: Vec<VpnFile>,
    #[serde(default)]
    pub username: String,
    #[serde(default)]
    pub password: String,
}

#[derive(Debug, Clone)]
pub struct NormalizedVpnBundle {
    pub config_name: String,
    pub config: String,
    pub files: Vec<VpnFile>,
    pub username: String,
    pub password: String,
}

fn is_file_option(opt: &str) -> bool {
    FILE_OPTIONS.contains(&opt)
}

fn is_inline_option(opt: &str) -> bool {
    is_file_option(opt) || opt == "peer-fingerprint"
}

fn is_allowed_option(opt: &str) -> bool {
    OPTIONS.contains(&opt)
}

fn is_valid_filename(name: &str) -> bool {
    let len = name.chars().count();
    if len == 0 || len > 120 || name == "." || name == ".." {
        return false;
    }
    name.chars()
        .all(|c| c.is_alphanumeric() || matches!(c, '_' | '.' | ' ' | '-'))
}

fn is_valid_base64_str(s: &str) -> bool {
    let max_b64_len = (MAX_FILE_BYTES * 7) / 5;
    if s.len() > max_b64_len || !s.len().is_multiple_of(4) {
        return false;
    }
    let bytes = s.as_bytes();
    let pad = bytes.iter().rev().take(2).take_while(|&&b| b == b'=').count();
    bytes[..bytes.len() - pad]
        .iter()
        .all(|b| b.is_ascii_alphanumeric() || *b == b'+' || *b == b'/')
}

fn is_lower_directive_name(s: &str) -> bool {
    let mut chars = s.chars();
    match chars.next() {
        Some(c) if c.is_ascii_lowercase() => {
            chars.all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
        }
        _ => false,
    }
}

fn is_tun_device(s: &str) -> bool {
    s.strip_prefix("tun")
        .map(|rest| rest.chars().all(|c| c.is_ascii_digit()))
        .unwrap_or(false)
}

fn parse_inline_open_tag(line: &str) -> Option<&str> {
    let inner = line.strip_prefix('<')?.strip_suffix('>')?;
    if !inner.is_empty()
        && inner
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
    {
        Some(inner)
    } else {
        None
    }
}

/// Splits an OpenVPN directive line into quote-stripped tokens while rejecting unclosed quotes.
pub(crate) fn tokenize_line(line: &str) -> Result<Vec<String>, String> {
    let mut result = Vec::new();
    let chars: Vec<char> = line.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        while i < chars.len() && chars[i].is_whitespace() {
            i += 1;
        }
        if i >= chars.len() {
            break;
        }
        match chars[i] {
            '"' => {
                i += 1;
                let start = i;
                let mut closed = false;
                while i < chars.len() {
                    if chars[i] == '\\' && i + 1 < chars.len() {
                        i += 2;
                        continue;
                    }
                    if chars[i] == '"' {
                        closed = true;
                        break;
                    }
                    i += 1;
                }
                if !closed {
                    return Err("VPN 配置包含未闭合的引号".to_string());
                }
                result.push(chars[start..i].iter().collect());
                i += 1;
                if i < chars.len() && !chars[i].is_whitespace() {
                    return Err("VPN 配置包含未闭合的引号".to_string());
                }
            }
            '\'' => {
                i += 1;
                let start = i;
                let mut closed = false;
                while i < chars.len() {
                    if chars[i] == '\'' {
                        closed = true;
                        break;
                    }
                    i += 1;
                }
                if !closed {
                    return Err("VPN 配置包含未闭合的引号".to_string());
                }
                result.push(chars[start..i].iter().collect());
                i += 1;
                if i < chars.len() && !chars[i].is_whitespace() {
                    return Err("VPN 配置包含未闭合的引号".to_string());
                }
            }
            _ => {
                let start = i;
                while i < chars.len() && !chars[i].is_whitespace() {
                    if chars[i] == '"' || chars[i] == '\'' {
                        return Err("VPN 配置包含未闭合的引号".to_string());
                    }
                    i += 1;
                }
                result.push(chars[start..i].iter().collect());
            }
        }
    }
    Ok(result)
}

fn has_disallowed_control_char(line: &str) -> bool {
    line.bytes()
        .any(|b| matches!(b, 0x01..=0x08 | 0x0b..=0x1f | 0x7f))
}

/// Validates a non-file directive and recursively applies identical rules to `setenv opt <cmd> ...`.
fn validate_directive(option: &str, args: &[String], nested: bool) -> Result<(), String> {
    if nested && (option.starts_with('-') || is_file_option(option) || matches!(option, "setenv" | "auth-user-pass")) {
        let msg = format!("暂不支持 VPN 指令: setenv opt {option}");
        return Err(msg.trim().to_string());
    }
    if !is_allowed_option(option) {
        if nested {
            let msg = format!("暂不支持 VPN 指令: setenv opt {option}");
            return Err(msg.trim().to_string());
        }
        return Err(if is_lower_directive_name(option) {
            format!("暂不支持 VPN 指令: {option}，请使用标准 OpenVPN 客户端配置")
        } else {
            "VPN 配置中存在无法识别的指令，请检查配置格式".to_string()
        });
    }
    if option == "dev" || option == "dev-type" {
        let dev = args.first().map(String::as_str).unwrap_or("");
        if args.len() != 1 || !is_tun_device(dev) {
            return Err("目前仅支持 TUN 类型的 VPN".to_string());
        }
    }
    if option == "remote" {
        let host = args.first().map(String::as_str).unwrap_or("");
        if host.is_empty() || host.starts_with('-') {
            return Err("VPN remote 地址无效".to_string());
        }
    }
    if option == "remote-cert-tls" && (args.len() != 1 || args[0] != "server") {
        return Err("VPN 必须验证服务端证书".to_string());
    }
    if option == "setenv" {
        let key = args.first().map(String::as_str).unwrap_or("");
        if !matches!(key, "CLIENT_CERT" | "opt" | "ALLOW_PASSWORD_SAVE") {
            return Err("VPN setenv 仅支持客户端元数据".to_string());
        }
        if key == "opt" {
            let nested_opt = args
                .get(1)
                .map(String::as_str)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| "暂不支持 VPN 指令: setenv opt".to_string())?;
            validate_directive(nested_opt, &args[2..], true)?;
        }
    }
    Ok(())
}

pub fn normalize_vpn_bundle(
    bundle: &VpnBundle,
    preserve_client_options: bool,
) -> Result<NormalizedVpnBundle, String> {
    if bundle.files.is_empty() || bundle.files.len() > MAX_FILE_COUNT {
        return Err("请导入一个 .ovpn 配置文件，以及它引用的证书文件（最多 20 个文件）".to_string());
    }

    let mut total_bytes = 0usize;
    let mut files: HashMap<String, Vec<u8>> = HashMap::new();
    let mut file_order: Vec<String> = Vec::with_capacity(bundle.files.len());

    for file in &bundle.files {
        if !is_valid_filename(&file.name) {
            return Err("VPN 文件名不能包含路径或特殊字符".to_string());
        }
        if files.contains_key(&file.name) {
            return Err(format!("VPN 文件重名: {}", file.name));
        }
        if !is_valid_base64_str(&file.content) {
            return Err("VPN 文件内容无效或超过 1 MB".to_string());
        }
        let bytes = B64
            .decode(&file.content)
            .map_err(|_| "VPN 文件内容无效或超过 1 MB".to_string())?;
        total_bytes = total_bytes.saturating_add(bytes.len());
        if bytes.is_empty() || bytes.len() > MAX_FILE_BYTES || total_bytes > MAX_TOTAL_BYTES {
            return Err("VPN 文件总大小不能超过 4 MB，单文件不能超过 1 MB".to_string());
        }
        file_order.push(file.name.clone());
        files.insert(file.name.clone(), bytes);
    }

    let ovpn_names: Vec<&String> = file_order
        .iter()
        .filter(|name| name.to_ascii_lowercase().ends_with(".ovpn"))
        .collect();
    if ovpn_names.len() != 1 {
        return Err("每个 VPN 需要且只能导入一个 .ovpn 文件".to_string());
    }
    let config_name = ovpn_names[0].clone();
    let raw_config = String::from_utf8(
        files
            .get(&config_name)
            .cloned()
            .ok_or_else(|| "缺少 .ovpn 配置文件".to_string())?,
    )
    .map_err(|_| "VPN 配置文件必须是有效的 UTF-8 文本".to_string())?;
    let config = raw_config.strip_prefix('\u{feff}').unwrap_or(&raw_config);
    if config.contains('\0') {
        return Err("VPN 配置包含无效字符".to_string());
    }

    let mut output: Vec<String> = Vec::new();
    let mut referenced: Vec<String> = Vec::new();
    let mut referenced_set: HashSet<String> = HashSet::new();
    let mut inline_tag: Option<String> = None;
    let mut has_remote = false;
    let mut has_client = false;
    let mut has_server_verification = false;
    let mut needs_login = false;

    for raw_line in config.split('\n') {
        let raw_line = raw_line.strip_suffix('\r').unwrap_or(raw_line);
        if has_disallowed_control_char(raw_line) {
            return Err("VPN 配置包含不允许的控制字符".to_string());
        }
        let line = raw_line.trim();
        if let Some(ref tag) = inline_tag {
            if line == format!("</{tag}>") {
                inline_tag = None;
            } else if line.contains('<') {
                return Err("VPN 内嵌证书区块格式无效".to_string());
            }
            output.push(raw_line.to_string());
            continue;
        }
        if line.is_empty() || line.starts_with('#') || line.starts_with(';') {
            continue;
        }
        if let Some(tag) = parse_inline_open_tag(line) {
            if !is_inline_option(tag) {
                return Err(format!("不支持的 VPN 内嵌区块: {tag}"));
            }
            inline_tag = Some(tag.to_string());
            output.push(line.to_string());
            continue;
        }

        let parts = tokenize_line(line)?;
        if parts.is_empty() {
            continue;
        }
        let option = parts[0].strip_prefix("--").unwrap_or(&parts[0]);
        let args = &parts[1..];

        if is_file_option(option) {
            if args.first().map(String::as_str) == Some("[inline]") {
                if args.len() > (if option == "tls-auth" { 2 } else { 1 })
                    || args
                        .get(1)
                        .map(|d| d != "0" && d != "1")
                        .unwrap_or(false)
                {
                    return Err(format!("VPN {option} 参数无效"));
                }
                if let Some(dir) = args.get(1) {
                    output.push(format!("{option} [inline] {dir}"));
                } else {
                    output.push(format!("{option} [inline]"));
                }
                continue;
            }
            // Resolve basename only against explicitly selected files, never the host filesystem.
            let raw_path = args.first().map(String::as_str).unwrap_or("");
            let normalized_path = raw_path.replace('\\', "/");
            let name = normalized_path.rsplit('/').next().unwrap_or("");
            if name.is_empty() || !files.contains_key(name) || name == config_name {
                return Err(format!("VPN 缺少 {option} 引用的文件，请一并导入对应证书"));
            }
            let max_args = if option == "tls-auth" { 2 } else { 1 };
            if args.len() > max_args
                || args
                    .get(1)
                    .map(|d| d != "0" && d != "1")
                    .unwrap_or(false)
            {
                return Err(format!("VPN {option} 参数无效"));
            }
            if referenced_set.insert(name.to_string()) {
                referenced.push(name.to_string());
            }
            if let Some(dir) = args.get(1) {
                output.push(format!("{option} \"{VIRTUAL_PROFILE_PREFIX}{name}\" {dir}"));
            } else {
                output.push(format!("{option} \"{VIRTUAL_PROFILE_PREFIX}{name}\""));
            }
            continue;
        }

        validate_directive(option, args, false)?;

        if (option == "dev" || option == "dev-type" || option == "setenv") && !preserve_client_options {
            continue;
        }
        if option == "auth-user-pass" {
            needs_login = true;
            continue;
        }
        if !preserve_client_options && matches!(option, "auth-retry" | "verb" | "mute") {
            continue;
        }
        if option == "remote" {
            has_remote = true;
        }
        if option == "client" || option == "tls-client" {
            has_client = true;
        }
        if option == "remote-cert-tls" {
            has_server_verification = true;
        }

        if args.is_empty() {
            output.push(option.to_string());
        } else {
            let quoted: Vec<String> = args
                .iter()
                .map(|arg| format!("\"{}\"", arg.replace('\\', "\\\\").replace('"', "\\\"")))
                .collect();
            output.push(format!("{option} {}", quoted.join(" ")));
        }
    }

    if inline_tag.is_some() {
        return Err("VPN 内嵌证书区块未闭合".to_string());
    }
    if !has_remote || !has_client {
        return Err("VPN 配置必须包含 client（或 tls-client）和 remote 指令".to_string());
    }

    let username = bundle.username.clone();
    let password = bundle.password.clone();
    if username.chars().any(|c| matches!(c, '\r' | '\n' | '\0'))
        || password.chars().any(|c| matches!(c, '\r' | '\n' | '\0'))
        || username.chars().count() > 512
        || password.chars().count() > 4096
    {
        return Err("VPN 账号或密码格式无效".to_string());
    }
    if needs_login && (username.is_empty() || password.is_empty()) {
        return Err("该 VPN 需要账号和密码，请填写 VPN 登录凭据".to_string());
    }
    if !username.is_empty() || !password.is_empty() {
        if username.is_empty() || password.is_empty() {
            return Err("请同时填写 VPN 账号和密码".to_string());
        }
        output.push("auth-user-pass /run/doraemon/auth.txt".to_string());
        if !preserve_client_options {
            output.push("auth-nocache".to_string());
            output.push("auth-retry none".to_string());
        }
    }
    if !preserve_client_options && !has_server_verification {
        output.push("remote-cert-tls server".to_string());
    }

    let out_files = referenced
        .into_iter()
        .filter_map(|name| {
            files.get(&name).map(|bytes| VpnFile {
                name,
                content: B64.encode(bytes),
            })
        })
        .collect();

    Ok(NormalizedVpnBundle {
        config_name,
        config: format!("{}\n", output.join("\n")),
        files: out_files,
        username,
        password,
    })
}
