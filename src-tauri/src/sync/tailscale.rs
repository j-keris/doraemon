use crate::models::TailscalePeerCandidate;
use std::collections::HashSet;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::path::Path;
use crate::db::hidden_command;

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

pub fn find_tailscale_cli() -> Option<String> {
    #[cfg(target_os = "macos")]
    let candidates = [
        "/usr/local/bin/tailscale",
        "/opt/homebrew/bin/tailscale",
        "/Applications/Tailscale.app/Contents/MacOS/Tailscale",
    ];
    #[cfg(target_os = "windows")]
    let candidates = [
        r"C:\Program Files\Tailscale\tailscale.exe",
        r"C:\Program Files (x86)\Tailscale\tailscale.exe",
    ];
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    let candidates = ["/usr/bin/tailscale", "/usr/local/bin/tailscale"];

    if let Ok(out) = {
        #[cfg(target_os = "windows")]
        {
            hidden_command("where").arg("tailscale").output()
        }
        #[cfg(not(target_os = "windows"))]
        {
            hidden_command("which").arg("tailscale").output()
        }
    } {
        if out.status.success() {
            if let Some(first) = String::from_utf8_lossy(&out.stdout)
                .lines()
                .map(str::trim)
                .find(|l| !l.is_empty())
            {
                if Path::new(first).exists() {
                    return Some(first.to_string());
                }
            }
        }
    }

    for path in candidates {
        if Path::new(path).exists() {
            return Some(path.to_string());
        }
    }
    None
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

    let output = match hidden_command(&cli_path)
        .args(["status", "--json"])
        .output()
    {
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

/// Optional defense-in-depth identity check via `tailscale whois --json`.
pub fn whois_peer_node_id(remote: SocketAddr) -> Option<String> {
    let cli = find_tailscale_cli()?;
    let out = hidden_command(cli)
        .args(["whois", "--json", &remote.to_string()])
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let val: serde_json::Value = serde_json::from_slice(&out.stdout).ok()?;
    val["Node"]["StableID"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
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
}
