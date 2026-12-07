use crate::models::VpnTrafficPoint;
use crate::vpn::bundle::{normalize_vpn_bundle, tokenize_line, VpnBundle, VIRTUAL_PROFILE_PREFIX};
use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine;
use std::collections::HashSet;
use std::net::Ipv6Addr;
use std::str::FromStr;

const SAFEGUARD_PREFIXES: &[&str] = &[
    "redirect-gateway",
    "redirect-private",
    "route default",
    "route 0.0.0.0 0.0.0.0",
    "route 0.0.0.0 128.0.0.0",
    "route 128.0.0.0 128.0.0.0",
    "route 0.0.0.0 192.0.0.0",
    "route 64.0.0.0 192.0.0.0",
    "route 128.0.0.0 192.0.0.0",
    "route 192.0.0.0 192.0.0.0",
    "route-ipv6 ::/0",
    "route-ipv6 0::/0",
    "route-ipv6 ::/1",
    "route-ipv6 8000::/1",
    "route-ipv6 2000::/3",
];

const DEFAULT_ROUTE_ERR: &str =
    "配置要求改变默认出口，请移除默认路由指令后导入；应用不会未经确认接管互联网流量";

const INLINEABLE_FILE_OPTIONS: &[&str] = &[
    "ca",
    "cert",
    "key",
    "tls-auth",
    "tls-crypt",
    "tls-crypt-v2",
    "extra-certs",
];

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CidrRange {
    pub start: u32,
    pub end: u32,
    pub network: String,
    pub mask: String,
    pub value: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PullFilterAction {
    Accept,
    Ignore,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct PushRouteFilter {
    pub route_nopull: bool,
    pub filters: Vec<(PullFilterAction, String)>,
}

impl PushRouteFilter {
    pub fn ignores_route(&self, raw_segment: &str) -> bool {
        if self.route_nopull {
            return true;
        }
        // OpenVPN evaluates pull-filter rules in order; first prefix match wins.
        for (action, prefix) in &self.filters {
            if !prefix.is_empty() && raw_segment.starts_with(prefix.as_str()) {
                return matches!(action, PullFilterAction::Ignore);
            }
        }
        false
    }
}

#[derive(Debug, Clone)]
pub struct PreparedProfile {
    pub config: String,
    pub routes: Vec<String>,
    pub warnings: Vec<String>,
    pub push_filter: PushRouteFilter,
}

#[derive(Debug, Clone)]
pub struct ByteCounter {
    pub received: u64,
    pub sent: u64,
    pub time_ms: i64,
}

#[derive(Debug, Clone, Default)]
pub struct TunnelMetricsState {
    pub status: String,
    pub phase: String,
    pub detail: String,
    pub received: u64,
    pub sent: u64,
    pub download: f64,
    pub upload: f64,
    pub connected_at: Option<i64>,
    pub counter: Option<ByteCounter>,
    pub sample_count: u64,
    pub history: Vec<VpnTrafficPoint>,
}

fn parse_ipv4_u32(s: &str) -> Option<u32> {
    let mut iter = s.split('.');
    let mut acc = 0u32;
    for _ in 0..4 {
        let part = iter.next()?;
        if part.is_empty()
            || !part.bytes().all(|b| b.is_ascii_digit())
            || (part.len() > 1 && part.starts_with('0'))
        {
            return None;
        }
        let octet: u8 = part.parse().ok()?;
        acc = (acc << 8) | (octet as u32);
    }
    if iter.next().is_some() {
        return None;
    }
    Some(acc)
}

fn format_ipv4_u32(n: u32) -> String {
    format!(
        "{}.{}.{}.{}",
        (n >> 24) & 255,
        (n >> 16) & 255,
        (n >> 8) & 255,
        n & 255
    )
}

pub fn cidr(value: &str) -> Result<CidrRange, String> {
    let (ip_str, bits_str) = value
        .split_once('/')
        .ok_or_else(|| format!("无效 IPv4 CIDR: {value}"))?;
    if bits_str.is_empty() || !bits_str.bytes().all(|b| b.is_ascii_digit()) {
        return Err(format!("无效 IPv4 CIDR: {value}"));
    }
    let ip = parse_ipv4_u32(ip_str).ok_or_else(|| {
        // Differentiate invalid octet (>255) from completely malformed CIDR.
        let parts: Vec<&str> = ip_str.split('.').collect();
        if parts.len() == 4 && parts.iter().all(|p| !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit())) {
            format!("无效网段: {value}")
        } else {
            format!("无效 IPv4 CIDR: {value}")
        }
    })?;
    let bits: u32 = bits_str
        .parse()
        .map_err(|_| format!("无效网段: {value}"))?;
    if !(1..=32).contains(&bits) {
        return Err(format!("无效网段: {value}"));
    }
    let mask = if bits == 32 {
        u32::MAX
    } else {
        u32::MAX << (32 - bits)
    };
    let start = ip & mask;
    let end = start | !mask;
    let network = format_ipv4_u32(start);
    let mask_str = format_ipv4_u32(mask);
    Ok(CidrRange {
        start,
        end,
        value: format!("{network}/{bits}"),
        network,
        mask: mask_str,
    })
}

pub fn overlaps(a: &CidrRange, b: &CidrRange) -> bool {
    a.start <= b.end && b.start <= a.end
}

fn is_rfc1918_bounds(start: u32, end: u32) -> bool {
    const PRIVATE: &[(u32, u32)] = &[
        (0x0a00_0000, 0x0aff_ffff), // 10.0.0.0/8
        (0xac10_0000, 0xac1f_ffff), // 172.16.0.0/12
        (0xc0a8_0000, 0xc0a8_ffff), // 192.168.0.0/16
    ];
    PRIVATE
        .iter()
        .any(|&(p_start, p_end)| start >= p_start && end <= p_end)
}

fn is_rfc1918(range: &CidrRange) -> bool {
    is_rfc1918_bounds(range.start, range.end)
}

fn is_uint_no_leading_zero(s: &str) -> bool {
    !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit()) && !(s.len() > 1 && s.starts_with('0'))
}

fn parse_contiguous_mask_bits(mask_str: &str) -> Option<u32> {
    let mask_u32 = parse_ipv4_u32(mask_str)?;
    if mask_u32 == 0 {
        return Some(0);
    }
    let inv = !mask_u32;
    if (inv & inv.wrapping_add(1)) != 0 {
        return None;
    }
    Some(mask_u32.leading_ones())
}

fn ipv4_subnet_in_rfc1918(ip: u32, bits: u32) -> bool {
    if !(8..=32).contains(&bits) {
        return false;
    }
    let mask = if bits == 32 {
        u32::MAX
    } else {
        u32::MAX << (32 - bits)
    };
    let start = ip & mask;
    let end = start | !mask;
    is_rfc1918_bounds(start, end)
}

fn is_private_ipv6_prefix(addr: Ipv6Addr, bits: u32) -> bool {
    let g0 = addr.segments()[0];
    // ULA fc00::/7 or link-local fe80::/10.
    (bits >= 7 && (g0 & 0xfe00) == 0xfc00) || (bits >= 10 && (g0 & 0xffc0) == 0xfe80)
}

pub fn routes(input: &[String]) -> Result<Vec<String>, String> {
    if input.len() > 64 {
        return Err("最多允许 64 个内网网段".to_string());
    }
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for value in input {
        let range = cidr(value)?;
        if !is_rfc1918(&range) {
            return Err("仅允许 RFC1918 私有 IPv4 网段，禁止默认路由".to_string());
        }
        if seen.insert(range.value.clone()) {
            out.push(range.value);
        }
    }
    Ok(out)
}

fn validate_ipv4_route_args(args: &[String]) -> Result<String, String> {
    if args.is_empty() || args.len() > 4 {
        return Err("VPN route 指令参数数量无效".to_string());
    }
    let first = args[0].as_str();
    if first.eq_ignore_ascii_case("default") {
        return Err(DEFAULT_ROUTE_ERR.to_string());
    }

    let (ip, prefix, gw_idx) = if let Some((ip_str, bits_str)) = first.split_once('/') {
        if args.len() > 3 {
            return Err("VPN route 指令参数数量无效".to_string());
        }
        let ip = parse_ipv4_u32(ip_str)
            .ok_or_else(|| format!("VPN route 目标地址无效: {first}"))?;
        if bits_str.is_empty()
            || !bits_str.bytes().all(|b| b.is_ascii_digit())
            || (bits_str.len() > 1 && bits_str.starts_with('0'))
        {
            return Err(format!("VPN route 前缀长度无效: {first}"));
        }
        let bits: u32 = bits_str
            .parse()
            .map_err(|_| format!("VPN route 前缀长度无效: {first}"))?;
        if bits == 0 {
            return Err(DEFAULT_ROUTE_ERR.to_string());
        }
        if bits > 32 {
            return Err(format!("VPN route 前缀长度无效: {first}"));
        }
        (ip, bits, 1usize)
    } else {
        let ip = parse_ipv4_u32(first)
            .ok_or_else(|| format!("VPN route 目标地址无效: {first}"))?;
        let bits = match args.get(1).map(String::as_str) {
            None | Some("default") => 32,
            Some(mask_str) => {
                let mask_u32 = parse_ipv4_u32(mask_str)
                    .ok_or_else(|| format!("VPN route 子网掩码无效: {mask_str}"))?;
                if mask_u32 == 0 {
                    return Err(DEFAULT_ROUTE_ERR.to_string());
                }
                let inv = !mask_u32;
                if (inv & inv.wrapping_add(1)) != 0 {
                    return Err(format!("VPN route 子网掩码无效: {mask_str}"));
                }
                mask_u32.leading_ones()
            }
        };
        (ip, bits, 2usize)
    };

    if let Some(gw) = args.get(gw_idx).map(String::as_str) {
        if !matches!(gw, "vpn_gateway" | "net_gateway" | "remote_host" | "default")
            && parse_ipv4_u32(gw).is_none()
        {
            return Err(format!("VPN route 网关参数无效: {gw}"));
        }
    }
    if let Some(metric) = args.get(gw_idx + 1).map(String::as_str) {
        if metric != "default"
            && (metric.is_empty()
                || !metric.bytes().all(|b| b.is_ascii_digit())
                || metric.parse::<u16>().is_err())
        {
            return Err(format!("VPN route metric 无效: {metric}"));
        }
    }

    if prefix <= 2 {
        return Err(DEFAULT_ROUTE_ERR.to_string());
    }
    let mask = if prefix == 32 {
        u32::MAX
    } else {
        u32::MAX << (32 - prefix)
    };
    let start = ip & mask;
    let end = start | !mask;
    let network = format_ipv4_u32(start);
    let range = CidrRange {
        start,
        end,
        value: format!("{network}/{prefix}"),
        network,
        mask: format_ipv4_u32(mask),
    };
    if !is_rfc1918(&range) {
        return Err("VPN route 仅允许 RFC1918 私有 IPv4 网段，禁止公网或默认出口路由".to_string());
    }
    Ok(range.value)
}

fn validate_ipv6_route_args(args: &[String]) -> Result<(), String> {
    if args.is_empty() || args.len() > 3 {
        return Err("VPN route-ipv6 指令参数数量无效".to_string());
    }
    let first = args[0].as_str();
    let (ip_str, bits_str) = first
        .split_once('/')
        .ok_or_else(|| format!("VPN route-ipv6 必须包含前缀长度: {first}"))?;
    let addr = Ipv6Addr::from_str(ip_str)
        .map_err(|_| format!("VPN route-ipv6 地址无效: {first}"))?;
    if bits_str.is_empty()
        || !bits_str.bytes().all(|b| b.is_ascii_digit())
        || (bits_str.len() > 1 && bits_str.starts_with('0'))
    {
        return Err(format!("VPN route-ipv6 前缀长度无效: {first}"));
    }
    let bits: u32 = bits_str
        .parse()
        .map_err(|_| format!("VPN route-ipv6 前缀长度无效: {first}"))?;
    if bits > 128 {
        return Err(format!("VPN route-ipv6 前缀长度无效: {first}"));
    }
    if bits <= 3 {
        return Err(DEFAULT_ROUTE_ERR.to_string());
    }
    // Only ULA (fc00::/7) is permitted; bits >= 7 ensures masked prefix cannot spill outside fc00::/7.
    if bits < 7 || (addr.segments()[0] & 0xfe00) != 0xfc00 {
        return Err("VPN route-ipv6 仅允许 ULA 私有网段 (fc00::/7)，禁止公网或默认出口路由".to_string());
    }
    if let Some(gw) = args.get(1).map(String::as_str) {
        if gw != "default" && Ipv6Addr::from_str(gw).is_err() {
            return Err(format!("VPN route-ipv6 网关参数无效: {gw}"));
        }
    }
    if let Some(metric) = args.get(2).map(String::as_str) {
        if metric != "default"
            && (metric.is_empty()
                || !metric.bytes().all(|b| b.is_ascii_digit())
                || metric.parse::<u16>().is_err())
        {
            return Err(format!("VPN route-ipv6 metric 无效: {metric}"));
        }
    }
    Ok(())
}

fn validate_ipv4_ifconfig_args(args: &[String]) -> Result<(), String> {
    if args.len() != 2 {
        return Err("VPN ifconfig 指令参数数量无效".to_string());
    }
    let ip1 = parse_ipv4_u32(&args[0])
        .ok_or_else(|| format!("VPN ifconfig 本地 IPv4 地址无效: {}", args[0]))?;
    if !is_rfc1918_bounds(ip1, ip1) {
        return Err("VPN ifconfig 本地地址仅允许 RFC1918 私有 IPv4".to_string());
    }
    if let Some(bits) = parse_contiguous_mask_bits(&args[1]) {
        if bits == 0 || !ipv4_subnet_in_rfc1918(ip1, bits) {
            return Err("VPN ifconfig 子网掩码超出 RFC1918 私有网段范围".to_string());
        }
        return Ok(());
    }
    let ip2 = parse_ipv4_u32(&args[1])
        .ok_or_else(|| format!("VPN ifconfig 子网掩码或对端地址无效: {}", args[1]))?;
    if !is_rfc1918_bounds(ip2, ip2) {
        return Err("VPN ifconfig 对端地址仅允许 RFC1918 私有 IPv4".to_string());
    }
    Ok(())
}

fn validate_ipv6_ifconfig_args(args: &[String]) -> Result<(), String> {
    if args.len() != 2 {
        return Err("VPN ifconfig-ipv6 指令参数数量无效".to_string());
    }
    let (ip_str, bits) = if let Some((ip_part, bits_str)) = args[0].split_once('/') {
        if !is_uint_no_leading_zero(bits_str) {
            return Err(format!("VPN ifconfig-ipv6 前缀长度无效: {}", args[0]));
        }
        let b: u32 = bits_str
            .parse()
            .map_err(|_| format!("VPN ifconfig-ipv6 前缀长度无效: {}", args[0]))?;
        if b > 128 {
            return Err(format!("VPN ifconfig-ipv6 前缀长度无效: {}", args[0]));
        }
        (ip_part, b)
    } else {
        (args[0].as_str(), 64)
    };
    let local = Ipv6Addr::from_str(ip_str)
        .map_err(|_| format!("VPN ifconfig-ipv6 本地地址无效: {}", args[0]))?;
    if !is_private_ipv6_prefix(local, bits) {
        return Err(
            "VPN ifconfig-ipv6 本地网段仅允许 ULA (fc00::/7) 或 link-local (fe80::/10)".to_string(),
        );
    }
    let peer = Ipv6Addr::from_str(&args[1])
        .map_err(|_| format!("VPN ifconfig-ipv6 对端地址无效: {}", args[1]))?;
    if !is_private_ipv6_prefix(peer, 128) {
        return Err(
            "VPN ifconfig-ipv6 对端地址仅允许 ULA (fc00::/7) 或 link-local (fe80::/10)".to_string(),
        );
    }
    Ok(())
}

fn unwrap_effective_directive(tokens: &[String]) -> Result<(&str, &[String]), String> {
    let opt = tokens
        .first()
        .map(String::as_str)
        .unwrap_or("");
    let args = if tokens.len() > 1 { &tokens[1..] } else { &[] };
    if opt == "setenv" && args.first().map(String::as_str) == Some("opt") {
        let nested = args
            .get(1)
            .map(String::as_str)
            .ok_or_else(|| "VPN setenv opt 缺少指令".to_string())?;
        if nested == "setenv" {
            return Err("暂不支持嵌套的 VPN setenv 指令".to_string());
        }
        return Ok((nested, &args[2..]));
    }
    Ok((opt, args))
}

fn parse_virtual_file_directive(line: &str) -> Option<(&str, &str, Option<&str>)> {
    let (opt, rest) = line.split_once(' ')?;
    if !INLINEABLE_FILE_OPTIONS.contains(&opt) {
        return None;
    }
    let after_prefix = rest.strip_prefix('"')?.strip_prefix(VIRTUAL_PROFILE_PREFIX)?;
    let (filename, tail) = after_prefix.split_once('"')?;
    if filename.is_empty() || filename.contains('\n') {
        return None;
    }
    let direction = match tail {
        "" => None,
        " 0" => Some("0"),
        " 1" => Some("1"),
        _ => return None,
    };
    Some((opt, filename, direction))
}

pub fn prepare_profile(bundle: &VpnBundle) -> Result<PreparedProfile, String> {
    let normalized = normalize_vpn_bundle(bundle, true)?;
    let mut output: Vec<String> = Vec::new();
    let mut static_routes: Vec<String> = Vec::new();
    let mut seen_routes: HashSet<String> = HashSet::new();
    let mut push_filter = PushRouteFilter::default();
    let mut in_block = false;

    for line in normalized.config.trim().split('\n') {
        if line.starts_with('<') {
            in_block = !line.starts_with("</");
            output.push(line.to_string());
            continue;
        }
        if in_block {
            output.push(line.to_string());
            continue;
        }
        let tokens = tokenize_line(line)?;
        if tokens.is_empty() {
            continue;
        }
        let option = tokens[0].as_str();
        let (eff_opt, eff_args) = unwrap_effective_directive(&tokens)?;
        if matches!(eff_opt, "redirect-gateway" | "redirect-private") {
            return Err(DEFAULT_ROUTE_ERR.to_string());
        }
        if eff_opt == "route" {
            let cidr_val = validate_ipv4_route_args(eff_args)?;
            if seen_routes.insert(cidr_val.clone()) {
                static_routes.push(cidr_val);
            }
        } else if eff_opt == "route-ipv6" {
            validate_ipv6_route_args(eff_args)?;
        } else if eff_opt == "ifconfig" {
            validate_ipv4_ifconfig_args(eff_args)?;
        } else if eff_opt == "ifconfig-ipv6" {
            validate_ipv6_ifconfig_args(eff_args)?;
        } else if eff_opt == "route-nopull" {
            push_filter.route_nopull = true;
        } else if eff_opt == "pull-filter" && eff_args.len() == 2 {
            match eff_args[0].as_str() {
                "accept" => push_filter
                    .filters
                    .push((PullFilterAction::Accept, eff_args[1].clone())),
                "ignore" | "reject" => push_filter
                    .filters
                    .push((PullFilterAction::Ignore, eff_args[1].clone())),
                _ => {}
            }
        }
        if option == "auth-user-pass" {
            output.push("auth-user-pass".to_string());
            continue;
        }
        if let Some((opt, filename, direction)) = parse_virtual_file_directive(line) {
            let file = normalized
                .files
                .iter()
                .find(|f| f.name == filename)
                .ok_or_else(|| format!("VPN 缺少 {opt} 引用的文件，请一并导入对应证书"))?;
            let decoded = B64
                .decode(&file.content)
                .map_err(|_| "证书文件格式无效".to_string())?;
            let content =
                String::from_utf8(decoded).map_err(|_| "证书文件格式无效".to_string())?;
            if content.contains('<') || content.contains('\0') {
                return Err("证书文件格式无效".to_string());
            }
            output.push(format!("<{opt}>"));
            output.push(content.trim().to_string());
            output.push(format!("</{opt}>"));
            if let Some(dir) = direction {
                output.push(format!("key-direction {dir}"));
            }
            continue;
        }
        if option == "pkcs12" {
            return Err("本机 VPN 请使用 PEM 格式内嵌证书".to_string());
        }
        output.push(line.to_string());
    }

    // Place safety filters first so imported accept filters cannot bypass them.
    // Do not inject compatibility ciphers or route-nopull.
    let mut final_lines: Vec<String> = SAFEGUARD_PREFIXES
        .iter()
        .map(|prefix| format!("pull-filter ignore \"{prefix}\""))
        .collect();
    final_lines.extend(output);
    final_lines.push("script-security 1".to_string());
    final_lines.push("auth-nocache".to_string());

    Ok(PreparedProfile {
        config: format!("{}\n", final_lines.join("\n")),
        routes: static_routes,
        warnings: Vec::new(),
        push_filter,
    })
}

pub fn consume_line(state: &mut TunnelMetricsState, line: &str, now_ms: i64) {
    if let Some(rest) = line.strip_prefix(">BYTECOUNT:") {
        let mut parts = rest.split(',');
        let (Some(rx_s), Some(tx_s)) = (parts.next(), parts.next()) else {
            return;
        };
        let (Ok(received), Ok(sent)) = (rx_s.trim().parse::<u64>(), tx_s.trim().parse::<u64>())
        else {
            return;
        };
        let (down, up, elapsed, had_old) = match &state.counter {
            Some(old) => {
                let elapsed = ((now_ms - old.time_ms) as f64 / 1000.0).max(0.001);
                let down = if received >= old.received {
                    received - old.received
                } else {
                    received
                };
                let up = if sent >= old.sent {
                    sent - old.sent
                } else {
                    sent
                };
                (down, up, elapsed, true)
            }
            None => (received, sent, 1.0, false),
        };
        state.received = state.received.saturating_add(down);
        state.sent = state.sent.saturating_add(up);
        state.download = if had_old { down as f64 / elapsed } else { 0.0 };
        state.upload = if had_old { up as f64 / elapsed } else { 0.0 };
        state.counter = Some(ByteCounter {
            received,
            sent,
            time_ms: now_ms,
        });
        state.sample_count += 1;
        state.history.push(VpnTrafficPoint {
            time: now_ms,
            download: state.download,
            upload: state.upload,
        });
        if state.history.len() > 120 {
            let drain_count = state.history.len() - 120;
            state.history.drain(..drain_count);
        }
    } else if let Some(rest) = line.strip_prefix(">STATE:") {
        let fields: Vec<&str> = rest.split(',').collect();
        let phase = fields.get(1).copied().unwrap_or("");
        let detail = fields.get(2).copied().unwrap_or("");
        state.phase = phase.to_string();
        state.detail = detail.to_string();
        state.status = match phase {
            "CONNECTED" => "connected".to_string(),
            "EXITING" => "stopping".to_string(),
            _ => "connecting".to_string(),
        };
        if phase == "CONNECTED" && state.connected_at.is_none() {
            state.connected_at = Some(now_ms);
        }
        if phase == "RECONNECTING" {
            state.download = 0.0;
            state.upload = 0.0;
        }
    }
}

fn extract_push_reply_tail(line: &str) -> Option<&str> {
    let idx = line.find("PUSH_REPLY,")?;
    let raw_tail = &line[idx + "PUSH_REPLY,".len()..];
    let tail = if idx > 0 && line.as_bytes()[idx - 1] == b'\'' {
        raw_tail.rsplit_once('\'').map(|(s, _)| s).unwrap_or(raw_tail)
    } else {
        raw_tail.trim_end_matches('\'')
    };
    Some(tail)
}

pub fn pushed_routes(line: &str) -> Vec<String> {
    pushed_routes_filtered(line, &PushRouteFilter::default())
}

pub fn pushed_routes_filtered(line: &str, filter: &PushRouteFilter) -> Vec<String> {
    if filter.route_nopull {
        return Vec::new();
    }
    let Some(tail) = extract_push_reply_tail(line) else {
        return Vec::new();
    };
    let mut seen = HashSet::new();
    let mut found = Vec::new();
    for segment in tail.split(',') {
        if filter.ignores_route(segment) {
            continue;
        }
        let Some(after_route) = segment.strip_prefix("route ") else {
            continue;
        };
        let mut tokens = after_route.split_whitespace();
        let (Some(ip_tok), Some(mask_tok)) = (tokens.next(), tokens.next()) else {
            continue;
        };
        let mask_clean = mask_tok.trim_end_matches(['\'', '"']);
        let Some(mask_u32) = parse_ipv4_u32(mask_clean) else {
            continue;
        };
        // Reject non-contiguous masks and 0.0.0.0.
        if mask_u32 == 0 {
            continue;
        }
        let inv = !mask_u32;
        if (inv & inv.wrapping_add(1)) != 0 {
            continue;
        }
        let prefix = mask_u32.leading_ones();
        if parse_ipv4_u32(ip_tok).is_none() {
            continue;
        }
        if let Ok(valid) = routes(&[format!("{ip_tok}/{prefix}")]) {
            for r in valid {
                if seen.insert(r.clone()) {
                    found.push(r);
                }
            }
        }
    }
    found
}

/// Checks whether a raw `PUSH_REPLY` option segment is guaranteed to be dropped by
/// the prepended `SAFEGUARD_PREFIXES` `pull-filter ignore "<prefix>"` directives.
/// Matches strictly on the un-trimmed segment without leading whitespace/quotes so
/// evasion variants (` redirect-gateway`, `route  0.0.0.0 ...`, `setenv opt ...`) are never skipped.
fn ignored_by_safeguard_pull_filter(raw_segment: &str) -> bool {
    SAFEGUARD_PREFIXES.iter().any(|prefix| {
        raw_segment == *prefix
            || raw_segment
                .strip_prefix(prefix)
                .is_some_and(|rest| rest.starts_with(' '))
    })
}

/// Validates server-pushed routing/tunnel options in a `PUSH_REPLY` log line.
/// Allows options already stripped verbatim by prepended `SAFEGUARD_PREFIXES` `pull-filter ignore`
/// rules (preserving compatibility with corporate servers that push `redirect-gateway def1`),
/// plus RFC1918 IPv4, IPv6 ULA routes, and IPv6 ULA/link-local `ifconfig-ipv6`;
/// rejects evasion variants, split public routes, malformed entries, and Tailscale (`100.64.0.0/10`).
pub fn validate_push_reply(line: &str) -> Result<(), String> {
    let Some(tail) = extract_push_reply_tail(line) else {
        return Ok(());
    };
    for segment in tail.split(',') {
        if ignored_by_safeguard_pull_filter(segment) {
            continue;
        }
        let seg = segment.trim();
        if seg.is_empty() {
            continue;
        }
        let tokens: Vec<String> = match tokenize_line(seg) {
            Ok(t) => t,
            Err(_) => seg
                .split_whitespace()
                .map(|s| s.trim_matches(['\'', '"']).to_string())
                .filter(|s| !s.is_empty())
                .collect(),
        };
        if tokens.is_empty() {
            continue;
        }
        let opt = tokens[0].strip_prefix("--").unwrap_or(&tokens[0]);
        let args = &tokens[1..];
        let (eff_opt, eff_args) =
            if opt == "setenv" && args.first().map(String::as_str) == Some("opt") {
                match args.get(1).map(String::as_str) {
                    Some(nested) => (nested, &args[2..]),
                    None => continue,
                }
            } else {
                (opt, args)
            };
        match eff_opt {
            "redirect-gateway" | "redirect-private" => {
                return Err(format!("服务端推送了禁止的默认路由指令: {eff_opt}"));
            }
            "route" => {
                validate_ipv4_route_args(eff_args)
                    .map_err(|e| format!("服务端推送了异常路由 ({seg}): {e}"))?;
            }
            "route-ipv6" => {
                validate_ipv6_route_args(eff_args)
                    .map_err(|e| format!("服务端推送了异常 IPv6 路由 ({seg}): {e}"))?;
            }
            "ifconfig" => {
                validate_ipv4_ifconfig_args(eff_args)
                    .map_err(|e| format!("服务端推送了异常隧道地址 ({seg}): {e}"))?;
            }
            "ifconfig-ipv6" => {
                validate_ipv6_ifconfig_args(eff_args)
                    .map_err(|e| format!("服务端推送了异常 IPv6 隧道地址 ({seg}): {e}"))?;
            }
            _ => {}
        }
    }
    Ok(())
}
