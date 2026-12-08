use crate::db::{hidden_command, resolve_command_path};
use crate::models::TailscalePeerCandidate;
use std::collections::{HashMap, HashSet};
use std::io::Read;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::path::Path;
use std::process::Stdio;
use std::sync::{Arc, Condvar, Mutex, OnceLock};
use std::time::{Duration, Instant};

const WHOIS_CACHE_TTL: Duration = Duration::from_secs(60);
const WHOIS_TIMEOUT: Duration = Duration::from_secs(5);
const STATUS_TIMEOUT: Duration = Duration::from_secs(8);
const CLI_CACHE_TTL: Duration = Duration::from_secs(30);
const MAX_CLI_OUTPUT_BYTES: usize = 4 * 1024 * 1024;

type WhoisSlot = Arc<(Mutex<Option<Result<String, String>>>, Condvar)>;

static TAILSCALE_CLI_CACHE: OnceLock<Mutex<Option<(Instant, Option<String>)>>> = OnceLock::new();
static WHOIS_CACHE: OnceLock<Mutex<HashMap<IpAddr, (String, Instant)>>> = OnceLock::new();
static WHOIS_INFLIGHT: OnceLock<Mutex<HashMap<IpAddr, WhoisSlot>>> = OnceLock::new();

#[derive(Debug, Clone, Default)]
pub struct TailscaleCliSnapshot {
    pub installed: bool,
    pub cli_path: Option<String>,
    pub running: bool,
    pub backend_state: String,
    pub self_node_id: Option<String>,
    pub self_host_name: Option<String>,
    pub self_dns_name: Option<String>,
    pub self_ips: Vec<String>,
    pub peers: Vec<TailscalePeerCandidate>,
    pub error: Option<String>,
}

/// Returns true iff `ip` lies inside Tailscale's CGNAT IPv4 (100.64.0.0/10) or ULA IPv6 (fd7a:115c:a1e0::/48) range.
pub fn is_tailscale_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => is_tailscale_ipv4(v4),
        IpAddr::V6(v6) => is_tailscale_ipv6(v6),
    }
}

fn is_tailscale_ipv4(v4: Ipv4Addr) -> bool {
    let o = v4.octets();
    o[0] == 100 && (64..=127).contains(&o[1])
}

fn is_tailscale_ipv6(v6: Ipv6Addr) -> bool {
    let s = v6.segments();
    s[0] == 0xfd7a && s[1] == 0x115c && s[2] == 0xa1e0
}

pub fn pick_preferred_tailscale_ip(ips: &[String]) -> Option<String> {
    // Prefer IPv4 CGNAT (100.x.y.z) for broad compatibility across macOS/Tailscale setups.
    ips.iter()
        .find(|s| {
            s.parse::<IpAddr>()
                .map(|ip| matches!(ip, IpAddr::V4(_)) && is_tailscale_ip(ip))
                .unwrap_or(false)
        })
        .or_else(|| {
            ips.iter().find(|s| {
                s.parse::<IpAddr>()
                    .map(is_tailscale_ip)
                    .unwrap_or(false)
            })
        })
        .cloned()
}

/// Validate and normalize a Tailscale peer address or callback URL.
/// Accepts:
/// - Tailscale IPv4 (`100.64.0.0/10`) or IPv6 (`fd7a:115c:a1e0::/48`)
/// - Tailscale MagicDNS hostname (`*.ts.net`)
/// - Full `http://` / `https://` URLs with NO userinfo, path, query, or fragment (returns bare host)
/// - Loopback (`127.0.0.1` / `::1`) ONLY when `allow_loopback` is true (tests).
pub fn normalize_and_validate_tailnet_address(
    raw: &str,
    allow_loopback: bool,
) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("对端地址不能为空".to_string());
    }
    if trimmed.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return Err("对端地址包含非法空白或控制字符".to_string());
    }

    let host_raw = if trimmed.contains("://") {
        let parsed = reqwest::Url::parse(trimmed)
            .map_err(|_| format!("回调地址 URL 格式无效: {trimmed}"))?;
        if !matches!(parsed.scheme(), "http" | "https") {
            return Err(format!("仅允许 http/https 协议: {trimmed}"));
        }
        if !parsed.username().is_empty() || parsed.password().is_some() {
            return Err("拒绝包含认证信息 (userinfo) 的回调地址".to_string());
        }
        if (!parsed.path().is_empty() && parsed.path() != "/")
            || parsed.query().is_some()
            || parsed.fragment().is_some()
        {
            return Err("拒绝包含多余路径、查询或锚点的回调地址".to_string());
        }
        parsed
            .host_str()
            .ok_or_else(|| "回调地址缺少主机名".to_string())?
            .trim_matches(|c| c == '[' || c == ']')
            .to_string()
    } else {
        if trimmed.contains('@')
            || trimmed.contains('/')
            || trimmed.contains('?')
            || trimmed.contains('#')
            || trimmed.contains('\\')
        {
            return Err(format!("对端地址包含非法字符: {trimmed}"));
        }
        let bare = trimmed.trim_matches(|c| c == '[' || c == ']');
        let probe = if bare.contains(':') {
            format!("http://[{bare}]:39421")
        } else {
            format!("http://{bare}:39421")
        };
        let parsed =
            reqwest::Url::parse(&probe).map_err(|_| format!("对端地址格式无效: {trimmed}"))?;
        if !parsed.username().is_empty() || parsed.password().is_some() {
            return Err("拒绝包含认证信息的对端地址".to_string());
        }
        parsed
            .host_str()
            .ok_or_else(|| format!("对端地址缺少主机名: {trimmed}"))?
            .trim_matches(|c| c == '[' || c == ']')
            .to_string()
    };

    if let Ok(ip) = host_raw.parse::<IpAddr>() {
        if is_tailscale_ip(ip) || (allow_loopback && ip.is_loopback()) {
            return Ok(ip.to_string());
        }
        return Err(format!("拒绝非 Tailscale IP 地址: {ip}"));
    }

    let lower = host_raw.trim_end_matches('.').to_ascii_lowercase();
    if is_valid_ts_net_hostname(&lower) {
        return Ok(lower);
    }

    Err(format!(
        "仅允许 Tailscale IP（100.64.0.0/10、fd7a:115c:a1e0::/48）或 .ts.net 域名: {trimmed}"
    ))
}

fn is_valid_ts_net_hostname(lower: &str) -> bool {
    if lower.is_empty() || lower.len() > 253 || !lower.ends_with(".ts.net") {
        return false;
    }
    let labels: Vec<&str> = lower.split('.').collect();
    if labels.len() < 3 {
        return false;
    }
    labels.iter().all(|label| {
        !label.is_empty()
            && label.len() <= 63
            && !label.starts_with('-')
            && !label.ends_with('-')
            && label
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-')
    })
}

fn probe_tailscale_cli() -> Option<String> {
    if let Some(resolved) = resolve_command_path("tailscale") {
        if resolved.is_file() {
            return Some(resolved.to_string_lossy().to_string());
        }
    }

    #[cfg(target_os = "macos")]
    let candidates = [
        "/Applications/Tailscale.app/Contents/MacOS/Tailscale",
        "/opt/homebrew/bin/tailscale",
        "/usr/local/bin/tailscale",
    ];
    #[cfg(target_os = "windows")]
    let candidates = [
        r"C:\Program Files\Tailscale\tailscale.exe",
        r"C:\Program Files (x86)\Tailscale\tailscale.exe",
    ];
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    let candidates = ["/usr/bin/tailscale", "/usr/local/bin/tailscale"];

    for path in candidates {
        if Path::new(path).is_file() {
            return Some(path.to_string());
        }
    }
    None
}

pub fn find_tailscale_cli() -> Option<String> {
    let cache = TAILSCALE_CLI_CACHE.get_or_init(|| Mutex::new(None));
    if let Ok(guard) = cache.lock() {
        if let Some((checked_at, cached)) = guard.as_ref() {
            if checked_at.elapsed() < CLI_CACHE_TTL {
                match cached {
                    Some(path) if Path::new(path).is_file() => return Some(path.clone()),
                    None => return None,
                    Some(_) => {}
                }
            }
        }
    }
    let found = probe_tailscale_cli();
    if let Ok(mut guard) = cache.lock() {
        *guard = Some((Instant::now(), found.clone()));
    }
    found
}

fn read_pipe_capped<R: Read>(mut reader: R, max_bytes: usize) -> Vec<u8> {
    let mut out = Vec::new();
    let mut buf = [0u8; 8192];
    loop {
        match reader.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => {
                if out.len() < max_bytes {
                    let take = n.min(max_bytes - out.len());
                    out.extend_from_slice(&buf[..take]);
                }
            }
            Err(_) => break,
        }
    }
    out
}

fn run_command_with_timeout(
    cmd: &mut std::process::Command,
    timeout: Duration,
) -> Result<std::process::Output, String> {
    let mut child = cmd
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| e.to_string())?;

    let mut out_pipe = child.stdout.take();
    let mut err_pipe = child.stderr.take();
    let out_handle = std::thread::spawn(move || {
        out_pipe
            .take()
            .map(|r| read_pipe_capped(r, MAX_CLI_OUTPUT_BYTES))
            .unwrap_or_default()
    });
    let err_handle = std::thread::spawn(move || {
        err_pipe
            .take()
            .map(|r| read_pipe_capped(r, MAX_CLI_OUTPUT_BYTES))
            .unwrap_or_default()
    });

    let deadline = Instant::now() + timeout;
    let status = loop {
        match child.try_wait() {
            Ok(Some(st)) => break st,
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    let _ = out_handle.join();
                    let _ = err_handle.join();
                    return Err(format!("命令执行超时（>{}s）", timeout.as_secs()));
                }
                std::thread::sleep(Duration::from_millis(50));
            }
            Err(e) => {
                let _ = child.kill();
                let _ = child.wait();
                let _ = out_handle.join();
                let _ = err_handle.join();
                return Err(e.to_string());
            }
        }
    };

    let stdout = out_handle.join().unwrap_or_default();
    let stderr = err_handle.join().unwrap_or_default();
    Ok(std::process::Output {
        status,
        stdout,
        stderr,
    })
}

pub fn query_tailscale_status(
    paired_node_ids: &HashSet<String>,
    paired_addrs: &HashSet<String>,
) -> TailscaleCliSnapshot {
    let Some(cli_path) = find_tailscale_cli() else {
        return TailscaleCliSnapshot {
            installed: false,
            backend_state: "NotInstalled".to_string(),
            error: Some("未检测到 Tailscale CLI，请先安装并登录 Tailscale".to_string()),
            ..Default::default()
        };
    };

    let mut cmd = hidden_command(&cli_path);
    cmd.args(["status", "--json"]);
    let output = match run_command_with_timeout(&mut cmd, STATUS_TIMEOUT) {
        Ok(o) => o,
        Err(e) => {
            return TailscaleCliSnapshot {
                installed: true,
                cli_path: Some(cli_path),
                backend_state: "Error".to_string(),
                error: Some(format!("执行 tailscale status 失败: {e}")),
                ..Default::default()
            };
        }
    };

    let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
    let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();

    if stdout.is_empty() {
        let msg = if stderr.is_empty() {
            "Tailscale 未运行或未登录".to_string()
        } else {
            stderr
        };
        return TailscaleCliSnapshot {
            installed: true,
            cli_path: Some(cli_path),
            backend_state: "Stopped".to_string(),
            error: Some(msg),
            ..Default::default()
        };
    }

    match parse_tailscale_status_json(&stdout, paired_node_ids, paired_addrs) {
        Ok(mut snap) => {
            snap.installed = true;
            snap.cli_path = Some(cli_path);
            if !output.status.success() && snap.error.is_none() && !stderr.is_empty() {
                snap.error = Some(stderr);
            }
            snap
        }
        Err(e) => TailscaleCliSnapshot {
            installed: true,
            cli_path: Some(cli_path),
            backend_state: "ParseError".to_string(),
            error: Some(e),
            ..Default::default()
        },
    }
}

pub fn parse_tailscale_status_json(
    raw: &str,
    paired_node_ids: &HashSet<String>,
    paired_addrs: &HashSet<String>,
) -> Result<TailscaleCliSnapshot, String> {
    let val: serde_json::Value =
        serde_json::from_str(raw).map_err(|e| format!("解析 Tailscale 状态 JSON 失败: {e}"))?;

    let backend_state = val["BackendState"]
        .as_str()
        .unwrap_or("Unknown")
        .to_string();
    let running = backend_state == "Running";

    let self_obj = &val["Self"];
    let self_node_id = self_obj["ID"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from);
    let self_host_name = self_obj["HostName"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from);
    let self_dns_name = self_obj["DNSName"]
        .as_str()
        .map(|s| s.trim().trim_end_matches('.'))
        .filter(|s| !s.is_empty())
        .map(String::from);
    let mut self_ips = extract_string_array(&self_obj["TailscaleIPs"]);
    if self_ips.is_empty() {
        self_ips = extract_string_array(&val["TailscaleIPs"]);
    }

    let mut peers = Vec::new();
    if let Some(peer_map) = val["Peer"].as_object() {
        for (_key, p) in peer_map {
            let ips = extract_string_array(&p["TailscaleIPs"]);
            if ips.is_empty() {
                continue;
            }
            let node_id = p["ID"].as_str().unwrap_or("").trim().to_string();
            let dns_name = p["DNSName"]
                .as_str()
                .unwrap_or("")
                .trim()
                .trim_end_matches('.')
                .to_string();
            let host_name = p["HostName"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(String::from)
                .unwrap_or_else(|| {
                    dns_name
                        .split('.')
                        .next()
                        .filter(|s| !s.is_empty())
                        .unwrap_or(&ips[0])
                        .to_string()
                });
            let os = p["OS"].as_str().unwrap_or("unknown").to_string();
            let online = p["Online"].as_bool().unwrap_or(false);
            let cur_addr = p["CurAddr"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(String::from);
            let relay = p["Relay"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(String::from);
            let direct = cur_addr.is_some();

            let already_paired = (!node_id.is_empty() && paired_node_ids.contains(&node_id))
                || ips.iter().any(|ip| paired_addrs.contains(ip))
                || (!dns_name.is_empty() && paired_addrs.contains(&dns_name));

            peers.push(TailscalePeerCandidate {
                node_id,
                host_name,
                dns_name,
                os,
                ips,
                online,
                direct,
                relay,
                cur_addr,
                already_paired,
            });
        }
    }

    // Sort: online first, macOS desktop devices next, then host name.
    peers.sort_by(|a, b| {
        b.online
            .cmp(&a.online)
            .then_with(|| (b.os.eq_ignore_ascii_case("macos")).cmp(&a.os.eq_ignore_ascii_case("macos")))
            .then_with(|| a.host_name.to_lowercase().cmp(&b.host_name.to_lowercase()))
    });

    Ok(TailscaleCliSnapshot {
        installed: true,
        cli_path: None,
        running,
        backend_state,
        self_node_id,
        self_host_name,
        self_dns_name,
        self_ips,
        peers,
        error: if running {
            None
        } else {
            Some("Tailscale 当前未处于 Running 状态，请打开 Tailscale 并连接网络".to_string())
        },
    })
}

fn extract_string_array(v: &serde_json::Value) -> Vec<String> {
    v.as_array()
        .map(|arr| {
            arr.iter()
                .filter_map(|x| x.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(String::from)
                .collect()
        })
        .unwrap_or_default()
}

/// Defense-in-depth identity check via `tailscale whois --json` with 60s TTL cache,
/// per-IP singleflight coalescing (anti-thundering-herd), and 5s timeout.
/// Returns `Err(reason)` when Tailscale CLI is unavailable, times out, or returns an invalid payload
/// so callers can enforce fail-closed authentication.
pub fn whois_peer_node_id_checked(remote: SocketAddr) -> Result<String, String> {
    let ip = remote.ip();
    let now = Instant::now();
    let cache = WHOIS_CACHE.get_or_init(|| Mutex::new(HashMap::new()));
    if let Ok(mut guard) = cache.lock() {
        if let Some((node_id, exp)) = guard.get(&ip) {
            if *exp > now {
                return Ok(node_id.clone());
            }
        }
        guard.remove(&ip);
    }

    // Coalesce concurrent cold-cache whois lookups for the same peer IP so a burst of requests
    // only spawns one `tailscale whois` subprocess.
    let inflight = WHOIS_INFLIGHT.get_or_init(|| Mutex::new(HashMap::new()));
    let (slot, is_leader) = {
        let mut map = inflight
            .lock()
            .map_err(|e| format!("whois 并发锁异常: {e}"))?;
        if let Some(existing) = map.get(&ip) {
            (Arc::clone(existing), false)
        } else {
            let created: WhoisSlot = Arc::new((Mutex::new(None), Condvar::new()));
            map.insert(ip, Arc::clone(&created));
            (created, true)
        }
    };

    if !is_leader {
        let (lock, cvar) = &*slot;
        let mut guard = lock
            .lock()
            .map_err(|e| format!("等待 whois 合并结果锁异常: {e}"))?;
        let wait_deadline = Instant::now() + WHOIS_TIMEOUT + Duration::from_secs(2);
        while guard.is_none() {
            let rem = wait_deadline.saturating_duration_since(Instant::now());
            if rem.is_zero() {
                return Err("等待 tailscale whois 合并结果超时".to_string());
            }
            let (g, _) = cvar
                .wait_timeout(guard, rem)
                .map_err(|e| format!("等待 whois 条件变量异常: {e}"))?;
            guard = g;
        }
        return guard
            .clone()
            .unwrap_or_else(|| Err("tailscale whois 合并结果缺失".to_string()));
    }

    struct InflightGuard<'a> {
        inflight: &'a Mutex<HashMap<IpAddr, WhoisSlot>>,
        ip: IpAddr,
        slot: WhoisSlot,
        finished: bool,
    }
    impl Drop for InflightGuard<'_> {
        fn drop(&mut self) {
            if !self.finished {
                if let Ok(mut map) = self.inflight.lock() {
                    map.remove(&self.ip);
                }
                if let Ok(mut g) = self.slot.0.lock() {
                    if g.is_none() {
                        *g = Some(Err("tailscale whois 校验意外中断".to_string()));
                    }
                }
                self.slot.1.notify_all();
            }
        }
    }

    let mut guard = InflightGuard {
        inflight,
        ip,
        slot: Arc::clone(&slot),
        finished: false,
    };

    let result: Result<String, String> = (|| {
        let cli = find_tailscale_cli().ok_or_else(|| "未检测到 Tailscale CLI".to_string())?;
        let mut cmd = hidden_command(cli);
        cmd.args(["whois", "--json", &remote.to_string()]);
        let out = run_command_with_timeout(&mut cmd, WHOIS_TIMEOUT)
            .map_err(|e| format!("tailscale whois 执行失败: {e}"))?;
        if !out.status.success() {
            let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
            return Err(if stderr.is_empty() {
                format!("tailscale whois 返回错误状态 {}", out.status)
            } else {
                format!("tailscale whois 失败: {stderr}")
            });
        }
        let val: serde_json::Value = serde_json::from_slice(&out.stdout)
            .map_err(|e| format!("解析 tailscale whois JSON 失败: {e}"))?;
        let node_id = val["Node"]["StableID"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from)
            .ok_or_else(|| "tailscale whois 缺少 Node.StableID".to_string())?;

        let done_now = Instant::now();
        if let Ok(mut cguard) = cache.lock() {
            cguard.retain(|_, (_, exp)| *exp > done_now);
            if cguard.len() >= 256 {
                cguard.clear();
            }
            cguard.insert(ip, (node_id.clone(), done_now + WHOIS_CACHE_TTL));
        }
        Ok(node_id)
    })();

    if let Ok(mut map) = inflight.lock() {
        map.remove(&ip);
    }
    if let Ok(mut g) = slot.0.lock() {
        *g = Some(result.clone());
    }
    slot.1.notify_all();
    guard.finished = true;
    result
}

/// Convenience wrapper returning `Option<String>` (e.g. best-effort pairing lookup).
pub fn whois_peer_node_id(remote: SocketAddr) -> Option<String> {
    whois_peer_node_id_checked(remote).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_tailscale_ip_ranges() {
        assert!(is_tailscale_ip("100.64.0.1".parse().unwrap()));
        assert!(is_tailscale_ip("100.100.100.100".parse().unwrap()));
        assert!(is_tailscale_ip("100.127.255.254".parse().unwrap()));
        assert!(!is_tailscale_ip("100.63.255.255".parse().unwrap()));
        assert!(!is_tailscale_ip("100.128.0.1".parse().unwrap()));
        assert!(!is_tailscale_ip("192.168.1.10".parse().unwrap()));
        assert!(!is_tailscale_ip("127.0.0.1".parse().unwrap()));
        assert!(is_tailscale_ip("fd7a:115c:a1e0::1234".parse().unwrap()));
        assert!(!is_tailscale_ip("fe80::1".parse().unwrap()));
    }

    #[test]
    fn parses_tailscale_status_json_and_sorts_peers() {
        let sample = r#"{
            "BackendState": "Running",
            "Self": {
                "ID": "nSelf1",
                "HostName": "mac-studio",
                "DNSName": "mac-studio.tailnet.ts.net.",
                "TailscaleIPs": ["100.72.1.5", "fd7a:115c:a1e0::5"]
            },
            "Peer": {
                "k1": {
                    "ID": "nOff",
                    "HostName": "iphone",
                    "DNSName": "iphone.tailnet.ts.net.",
                    "OS": "iOS",
                    "TailscaleIPs": ["100.72.1.9"],
                    "Online": false,
                    "Relay": "hkg"
                },
                "k2": {
                    "ID": "nMacB",
                    "HostName": "macbook-pro",
                    "DNSName": "macbook-pro.tailnet.ts.net.",
                    "OS": "macOS",
                    "TailscaleIPs": ["100.72.1.12"],
                    "Online": true,
                    "CurAddr": "192.168.1.22:41641",
                    "Relay": "hkg"
                }
            }
        }"#;
        let mut paired_ids = HashSet::new();
        paired_ids.insert("nMacB".to_string());
        let snap = parse_tailscale_status_json(sample, &paired_ids, &HashSet::new()).unwrap();
        assert!(snap.running);
        assert_eq!(snap.self_host_name.as_deref(), Some("mac-studio"));
        assert_eq!(snap.self_dns_name.as_deref(), Some("mac-studio.tailnet.ts.net"));
        assert_eq!(snap.peers.len(), 2);
        assert_eq!(snap.peers[0].host_name, "macbook-pro");
        assert!(snap.peers[0].online);
        assert!(snap.peers[0].direct);
        assert!(snap.peers[0].already_paired);
        assert!(!snap.peers[1].already_paired);
    }

    #[test]
    fn validates_tailnet_addresses_and_rejects_injection() {
        assert_eq!(
            normalize_and_validate_tailnet_address("100.64.0.2", false).unwrap(),
            "100.64.0.2"
        );
        assert_eq!(
            normalize_and_validate_tailnet_address("fd7a:115c:a1e0::1", false).unwrap(),
            "fd7a:115c:a1e0::1"
        );
        assert_eq!(
            normalize_and_validate_tailnet_address("mac.tail123.ts.net.", false).unwrap(),
            "mac.tail123.ts.net"
        );
        assert_eq!(
            normalize_and_validate_tailnet_address("https://100.72.1.5", false).unwrap(),
            "100.72.1.5"
        );
        assert!(normalize_and_validate_tailnet_address("127.0.0.1", false).is_err());
        assert_eq!(
            normalize_and_validate_tailnet_address("127.0.0.1", true).unwrap(),
            "127.0.0.1"
        );
        assert!(normalize_and_validate_tailnet_address("192.168.1.10", false).is_err());
        assert!(normalize_and_validate_tailnet_address("169.254.169.254", false).is_err());
        assert!(normalize_and_validate_tailnet_address("evil.example.com", false).is_err());
        assert!(normalize_and_validate_tailnet_address("ts.net", false).is_err());
        assert!(normalize_and_validate_tailnet_address("ftp://100.64.0.1", false).is_err());
        assert!(normalize_and_validate_tailnet_address("http://user@100.64.0.1", false).is_err());
        assert!(normalize_and_validate_tailnet_address("http://100.64.0.1/ssrf", false).is_err());
        assert!(normalize_and_validate_tailnet_address("http://100.64.0.1?x=1", false).is_err());
        assert!(normalize_and_validate_tailnet_address("100.64.0.1:8080", false).is_err());
    }
}
