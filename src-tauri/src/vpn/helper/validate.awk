# Doraemon VPN helper — root-side OpenVPN config validator.
#
# Runs as root before every launch. The app already validates imported profiles
# (src-tauri/src/vpn/bundle.rs & profile.rs), but the helper socket is reachable
# by any process of the installing user, so the privileged side must not trust
# the client: only networking/TLS client directives and private RFC1918/ULA
# routes are accepted. Anything that can run programs, load plugins, read or
# write host files, include other configs, or hijack the default route is rejected.
#
# Usage: awk -f validate.awk config   (exit 0 = accepted, message on stderr otherwise)

function fail(message) {
  if (!failed) printf "第 %d 行：%s\n", NR, message > "/dev/stderr"
  failed = 1
  exit 1
}
function unq(s) {
  if (length(s) >= 2 && ((substr(s, 1, 1) == "\"" && substr(s, length(s), 1) == "\"") || (substr(s, 1, 1) == "'" && substr(s, length(s), 1) == "'"))) {
    return substr(s, 2, length(s) - 2)
  }
  return s
}
function tokenize(line, t,    len, i, c, q, tok, n) {
  for (i in t) delete t[i]
  len = length(line)
  i = 1
  n = 0
  while (i <= len) {
    c = substr(line, i, 1)
    while (i <= len && (c == " " || c == "\t")) {
      i++
      c = substr(line, i, 1)
    }
    if (i > len) break
    if (c == "\"" || c == "'") {
      q = c
      tok = q
      i++
      while (i <= len) {
        c = substr(line, i, 1)
        tok = tok c
        i++
        if (c == q) break
      }
      if (length(tok) < 2 || substr(tok, length(tok), 1) != q) fail("包含未闭合的引号")
      if (i <= len) {
        c = substr(line, i, 1)
        if (c != " " && c != "\t") fail("包含未闭合的引号")
      }
      t[++n] = tok
    } else {
      tok = ""
      while (i <= len) {
        c = substr(line, i, 1)
        if (c == " " || c == "\t") break
        if (c == "\"" || c == "'") fail("包含未闭合的引号")
        tok = tok c
        i++
      }
      t[++n] = tok
    }
  }
  return n
}
function is_uint_no_leading_zero(s) {
  if (s !~ /^[0-9]+$/) return 0
  if (length(s) > 1 && substr(s, 1, 1) == "0") return 0
  return 1
}
function parse_ipv4(s, out,    parts, cnt, i, p) {
  cnt = split(s, parts, ".")
  if (cnt != 4) return 0
  for (i = 1; i <= 4; i++) {
    p = parts[i]
    if (!is_uint_no_leading_zero(p)) return 0
    if (p + 0 > 255) return 0
    out[i] = p + 0
  }
  return 1
}
function hex_to_int(h,    i, ch, v, pos) {
  if (length(h) < 1 || length(h) > 4) return -1
  h = tolower(h)
  v = 0
  for (i = 1; i <= length(h); i++) {
    ch = substr(h, i, 1)
    pos = index("0123456789abcdef", ch)
    if (pos == 0) return -1
    v = v * 16 + (pos - 1)
  }
  return v
}
function parse_ipv6_side(side, vals, allow_v4,    parts, cnt, i, p, v, v4, n) {
  n = 0
  if (side == "") return 0
  cnt = split(side, parts, ":")
  for (i = 1; i <= cnt; i++) {
    p = parts[i]
    if (p == "") return -1
    if (i == cnt && allow_v4 && index(p, ".") > 0) {
      if (!parse_ipv4(p, v4)) return -1
      vals[++n] = v4[1] * 256 + v4[2]
      vals[++n] = v4[3] * 256 + v4[4]
    } else {
      v = hex_to_int(p)
      if (v < 0) return -1
      vals[++n] = v
    }
  }
  return n
}
function parse_ipv6(s, groups,    dc, left, right, lv, rv, ln, rn, fill, idx, i) {
  if (s == "" || index(s, ":::") > 0) return 0
  dc = index(s, "::")
  if (dc > 0) {
    left = substr(s, 1, dc - 1)
    right = substr(s, dc + 2)
    if (index(right, "::") > 0) return 0
    ln = parse_ipv6_side(left, lv, 0)
    rn = parse_ipv6_side(right, rv, 1)
    if (ln < 0 || rn < 0 || ln + rn >= 8) return 0
    fill = 8 - ln - rn
    idx = 0
    for (i = 1; i <= ln; i++) groups[++idx] = lv[i]
    for (i = 1; i <= fill; i++) groups[++idx] = 0
    for (i = 1; i <= rn; i++) groups[++idx] = rv[i]
    return idx == 8
  }
  ln = parse_ipv6_side(s, lv, 1)
  if (ln != 8) return 0
  for (i = 1; i <= 8; i++) groups[i] = lv[i]
  return 1
}
function check_ipv4_route(t, start, argc,    a1, a2, gw_tok, met_tok, gw_idx, slash, ip_part, bits_str, bits, ip, gw, j, step, s_oct, e_oct, r_start, r_end) {
  if (argc < 1 || argc > 4) fail("route 参数数量无效")
  a1 = unq(t[start + 1])
  if (tolower(a1) == "default") fail("禁止默认路由")
  slash = index(a1, "/")
  if (slash > 0) {
    if (argc > 3) fail("route 参数数量无效")
    ip_part = substr(a1, 1, slash - 1)
    bits_str = substr(a1, slash + 1)
    if (!parse_ipv4(ip_part, ip)) fail("route IPv4 地址无效")
    if (!is_uint_no_leading_zero(bits_str)) fail("route 前缀长度无效")
    bits = bits_str + 0
    if (bits == 0) fail("禁止默认路由")
    if (bits < 1 || bits > 32) fail("route 前缀长度无效")
    gw_idx = 2
  } else {
    if (!parse_ipv4(a1, ip)) fail("route IPv4 地址无效")
    if (argc == 1) {
      bits = 32
    } else {
      a2 = unq(t[start + 2])
      if (a2 == "default") {
        bits = 32
      } else if (a2 in mask_to_bits) {
        bits = mask_to_bits[a2]
        if (bits == 0) fail("禁止默认路由")
      } else {
        fail("route 子网掩码无效")
      }
    }
    gw_idx = 3
  }
  if (argc >= gw_idx) {
    gw_tok = unq(t[start + gw_idx])
    if (gw_tok != "vpn_gateway" && gw_tok != "net_gateway" && gw_tok != "remote_host" && gw_tok != "default" && !parse_ipv4(gw_tok, gw)) {
      fail("route 网关参数无效")
    }
  }
  if (argc >= gw_idx + 1) {
    met_tok = unq(t[start + gw_idx + 1])
    if (met_tok != "default" && (met_tok !~ /^[0-9]+$/ || met_tok + 0 > 65535)) {
      fail("route metric 无效")
    }
  }
  if (bits <= 2) fail("禁止默认或拆分默认路由")
  r_start = 0
  r_end = 0
  for (j = 1; j <= 4; j++) {
    step = 256 - mask_oct[bits, j]
    s_oct = int(ip[j] / step) * step
    e_oct = s_oct + step - 1
    r_start = r_start * 256 + s_oct
    r_end = r_end * 256 + e_oct
  }
  if (!is_rfc1918_range(r_start, r_end)) {
    fail("route 仅允许 RFC1918 私有 IPv4 网段")
  }
}
function is_rfc1918_range(r_start, r_end) {
  return (r_start >= p1_s && r_end <= p1_e) || (r_start >= p2_s && r_end <= p2_e) || (r_start >= p3_s && r_end <= p3_e)
}
function ipv4_subnet_in_rfc1918(ip, bits,    j, step, s_oct, e_oct, r_start, r_end) {
  if (bits < 8 || bits > 32) return 0
  r_start = 0
  r_end = 0
  for (j = 1; j <= 4; j++) {
    step = 256 - mask_oct[bits, j]
    s_oct = int(ip[j] / step) * step
    e_oct = s_oct + step - 1
    r_start = r_start * 256 + s_oct
    r_end = r_end * 256 + e_oct
  }
  return is_rfc1918_range(r_start, r_end)
}
function is_private_ipv6_prefix(g1, bits) {
  # ULA fc00::/7 (0xfc00..0xfdff) or link-local fe80::/10 (0xfe80..0xfebf).
  if (bits >= 7 && g1 >= 64512 && g1 <= 65023) return 1
  if (bits >= 10 && g1 >= 65152 && g1 <= 65215) return 1
  return 0
}
function check_ipv4_ifconfig(t, start, argc,    a1, a2, ip1, ip2, v1, v2, bits) {
  if (argc != 2) fail("ifconfig 参数数量无效")
  a1 = unq(t[start + 1])
  a2 = unq(t[start + 2])
  if (!parse_ipv4(a1, ip1)) fail("ifconfig 本地 IPv4 地址无效")
  v1 = ((ip1[1] * 256 + ip1[2]) * 256 + ip1[3]) * 256 + ip1[4]
  if (!is_rfc1918_range(v1, v1)) fail("ifconfig 本地地址仅允许 RFC1918 私有 IPv4")
  if (a2 in mask_to_bits) {
    bits = mask_to_bits[a2]
    if (bits == 0 || !ipv4_subnet_in_rfc1918(ip1, bits)) {
      fail("ifconfig 子网掩码超出 RFC1918 私有网段范围")
    }
    return
  }
  if (!parse_ipv4(a2, ip2)) fail("ifconfig 子网掩码或对端地址无效")
  v2 = ((ip2[1] * 256 + ip2[2]) * 256 + ip2[3]) * 256 + ip2[4]
  if (!is_rfc1918_range(v2, v2)) fail("ifconfig 对端地址仅允许 RFC1918 私有 IPv4")
}
function check_ipv6_ifconfig(t, start, argc,    a1, a2, slash, ip_part, bits_str, bits, g1, g2) {
  if (argc != 2) fail("ifconfig-ipv6 参数数量无效")
  a1 = unq(t[start + 1])
  a2 = unq(t[start + 2])
  slash = index(a1, "/")
  if (slash > 0) {
    ip_part = substr(a1, 1, slash - 1)
    bits_str = substr(a1, slash + 1)
    if (!is_uint_no_leading_zero(bits_str)) fail("ifconfig-ipv6 前缀长度无效")
    bits = bits_str + 0
    if (bits > 128) fail("ifconfig-ipv6 前缀长度无效")
  } else {
    ip_part = a1
    bits = 64
  }
  if (!parse_ipv6(ip_part, g1)) fail("ifconfig-ipv6 本地地址无效")
  if (!is_private_ipv6_prefix(g1[1], bits)) {
    fail("ifconfig-ipv6 本地网段仅允许 ULA (fc00::/7) 或 link-local (fe80::/10)")
  }
  if (!parse_ipv6(a2, g2)) fail("ifconfig-ipv6 对端地址无效")
  if (!is_private_ipv6_prefix(g2[1], 128)) {
    fail("ifconfig-ipv6 对端地址仅允许 ULA (fc00::/7) 或 link-local (fe80::/10)")
  }
}
function check_ipv6_route(t, start, argc,    a1, a2, a3, slash, ip_part, bits_str, bits, g, gw) {
  if (argc < 1 || argc > 3) fail("route-ipv6 参数数量无效")
  a1 = unq(t[start + 1])
  slash = index(a1, "/")
  if (slash == 0) fail("route-ipv6 必须包含前缀长度")
  ip_part = substr(a1, 1, slash - 1)
  bits_str = substr(a1, slash + 1)
  if (!parse_ipv6(ip_part, g)) fail("route-ipv6 地址无效")
  if (!is_uint_no_leading_zero(bits_str)) fail("route-ipv6 前缀长度无效")
  bits = bits_str + 0
  if (bits > 128) fail("route-ipv6 前缀长度无效")
  if (bits <= 3) fail("禁止 IPv6 默认或公网拆分路由")
  # Only ULA (fc00::/7, first 16-bit group 0xfc00..0xfdff) is allowed.
  if (bits < 7 || g[1] < 64512 || g[1] > 65023) {
    fail("route-ipv6 仅允许 ULA 私有网段 (fc00::/7)")
  }
  if (argc >= 2) {
    a2 = unq(t[start + 2])
    if (a2 != "default" && !parse_ipv6(a2, gw)) fail("route-ipv6 网关参数无效")
  }
  if (argc == 3) {
    a3 = unq(t[start + 3])
    if (a3 != "default" && (a3 !~ /^[0-9]+$/ || a3 + 0 > 65535)) fail("route-ipv6 metric 无效")
  }
}
# Validate the directive t[start] with arguments t[start+1..n].
function check(t, start, n, nested,    opt, argc, a1, a2) {
  opt = t[start]
  if (!nested) sub(/^--/, "", opt)
  else opt = unq(opt)
  if (opt !~ /^[a-z][a-z0-9-]*$/) fail("无法识别的指令")
  if (!(opt in allow)) fail("不允许的指令 " opt)
  argc = n - start
  a1 = (argc >= 1 ? unq(t[start + 1]) : "")
  a2 = (argc >= 2 ? unq(t[start + 2]) : "")
  if (opt in fileopt) {
    if (nested) fail(opt " 不允许嵌套")
    # Files must be embedded; the root process never opens host paths.
    if (argc == 0) fail(opt " 缺少内嵌参数")
    if (a1 != "[inline]" || argc > 2) fail(opt " 只允许内嵌证书")
    if (argc == 2 && (opt != "tls-auth" || a2 !~ /^[01]$/)) fail(opt " 参数无效")
    return
  }
  if (opt == "auth-user-pass" && nested) fail("auth-user-pass 不允许嵌套")
  if (opt == "management-client") { if (nested) fail("management-client 不允许嵌套"); client++ }
  if (opt == "route-nopull" && !nested) { has_route_nopull = 1 }
  if (opt in noargs) { if (argc != 0) fail(opt " 不允许参数"); return }
  if (opt == "script-security") { if (argc != 1 || a1 !~ /^[01]$/) fail("script-security 只允许 0 或 1"); return }
  if (opt == "dev" || opt == "dev-type") { if (argc != 1 || a1 !~ /^tun[0-9]*$/) fail("仅支持 TUN"); return }
  if (opt == "remote-cert-tls") { if (argc != 1 || a1 != "server") fail("remote-cert-tls 仅允许 server"); return }
  if (opt == "remote") { if (argc < 1 || a1 == "" || substr(a1, 1, 1) == "-") fail("remote 地址无效"); return }
  if (opt == "route") { check_ipv4_route(t, start, argc); return }
  if (opt == "route-ipv6") { check_ipv6_route(t, start, argc); return }
  if (opt == "ifconfig") { check_ipv4_ifconfig(t, start, argc); return }
  if (opt == "ifconfig-ipv6") { check_ipv6_ifconfig(t, start, argc); return }
  if (opt == "pull-filter") {
    if (argc != 2) fail("pull-filter 参数数量无效")
    if (a1 != "accept" && a1 != "ignore" && a1 != "reject") fail("pull-filter 动作无效")
    if (a1 == "accept") seen_pull_accept = 1
    if (!nested && (a1 == "ignore" || a1 == "reject") && !seen_pull_accept && (a2 in req_safeguard)) {
      if (!(a2 in seen_safeguard)) {
        seen_safeguard[a2] = 1
        seen_safeguard_count++
      }
    }
    return
  }
  if (opt == "management") {
    if (nested) fail("management 不允许嵌套")
    if (argc != 2 || a2 != "unix" || a1 !~ /^\/[A-Za-z0-9._\/+-]+\/dvpn-[A-Za-z0-9]+\/m$/ || a1 ~ /\.\./) fail("management 套接字无效")
    management++
    return
  }
  if (opt == "setenv") {
    if (nested) fail("setenv 不允许嵌套")
    # "setenv opt X" makes OpenVPN process X as a directive: validate it recursively.
    if (a1 == "opt") { if (argc < 2) fail("setenv opt 缺少指令"); check(t, start + 2, n, 1); return }
    if (a1 != "CLIENT_CERT" && a1 != "ALLOW_PASSWORD_SAVE") fail("setenv 仅支持客户端元数据")
  }
}
BEGIN {
  n = split("client tls-client dev dev-type proto remote remote-random remote-random-hostname " \
    "resolv-retry nobind persist-key persist-tun remote-cert-tls verify-x509-name peer-fingerprint " \
    "cipher data-ciphers data-ciphers-fallback auth auth-nocache auth-retry auth-user-pass " \
    "tls-version-min tls-version-max tls-cipher tls-ciphersuites key-direction reneg-sec " \
    "connect-retry connect-retry-max connect-timeout server-poll-timeout float " \
    "keepalive ping ping-restart ping-exit explicit-exit-notify tun-mtu mssfix fragment " \
    "sndbuf rcvbuf fast-io tcp-nodelay comp-lzo compress allow-compression " \
    "pull pull-filter route route-ipv6 route-nopull route-delay route-metric " \
    "dhcp-option verb mute setenv push-peer-info topology ifconfig ifconfig-ipv6 " \
    "inactive hand-window tran-window replay-window mute-replay-warnings auth-token-user " \
    "script-security management management-client management-hold management-query-passwords " \
    "ca cert key tls-auth tls-crypt tls-crypt-v2 extra-certs", list, " ")
  for (i = 1; i <= n; i++) allow[list[i]] = 1
  n = split("ca cert key tls-auth tls-crypt tls-crypt-v2 extra-certs", list, " ")
  for (i = 1; i <= n; i++) fileopt[list[i]] = 1
  n = split("ca cert key tls-auth tls-crypt tls-crypt-v2 extra-certs peer-fingerprint", list, " ")
  for (i = 1; i <= n; i++) inlineopt[list[i]] = 1
  n = split("auth-user-pass auth-nocache management-client management-hold management-query-passwords client tls-client nobind persist-key persist-tun pull route-nopull", list, " ")
  for (i = 1; i <= n; i++) noargs[list[i]] = 1

  for (bits = 0; bits <= 32; bits++) {
    rem = bits
    ms = ""
    for (j = 1; j <= 4; j++) {
      if (rem >= 8) { mo = 255; rem -= 8 }
      else if (rem <= 0) { mo = 0 }
      else {
        step = 1
        for (k = 0; k < 8 - rem; k++) step *= 2
        mo = 256 - step
        rem = 0
      }
      mask_oct[bits, j] = mo
      ms = (j == 1 ? mo : ms "." mo)
    }
    mask_to_bits[ms] = bits
  }
  p1_s = 10 * 16777216; p1_e = p1_s + 16777215
  p2_s = (172 * 256 + 16) * 65536; p2_e = p2_s + 16 * 65536 - 1
  p3_s = (192 * 256 + 168) * 65536; p3_e = p3_s + 65535

  # Must stay strictly aligned with SAFEGUARD_PREFIXES in src-tauri/src/vpn/profile.rs (15 rules).
  req_safeguard["redirect-gateway"] = 1
  req_safeguard["redirect-private"] = 1
  req_safeguard["route default"] = 1
  req_safeguard["route 0.0.0.0 0.0.0.0"] = 1
  req_safeguard["route 0.0.0.0 128.0.0.0"] = 1
  req_safeguard["route 128.0.0.0 128.0.0.0"] = 1
  req_safeguard["route 0.0.0.0 192.0.0.0"] = 1
  req_safeguard["route 64.0.0.0 192.0.0.0"] = 1
  req_safeguard["route 128.0.0.0 192.0.0.0"] = 1
  req_safeguard["route 192.0.0.0 192.0.0.0"] = 1
  req_safeguard["route-ipv6 ::/0"] = 1
  req_safeguard["route-ipv6 0::/0"] = 1
  req_safeguard["route-ipv6 ::/1"] = 1
  req_safeguard["route-ipv6 8000::/1"] = 1
  req_safeguard["route-ipv6 2000::/3"] = 1
  req_safeguard_total = 15
  seen_safeguard_count = 0
}
{
  line = $0
  sub(/\r$/, "", line)
  if (length(line) > 254) fail("单行长度超过 254 字节上限")
  if (line ~ /[\001-\010\013-\037\177]/) fail("不允许控制字符")
  gsub(/^[ \t]+|[ \t]+$/, "", line)
  if (block != "") {
    if (line == "</" block ">") block = ""
    else if (line ~ /</) fail("内嵌区块格式无效")
    next
  }
  if (line == "" || line ~ /^[#;]/) next
  if (line ~ /^<[a-z0-9-]+>$/) {
    block = substr(line, 2, length(line) - 2)
    if (!(block in inlineopt)) fail("不允许的内嵌区块 " block)
    next
  }
  if (line ~ /\\/) fail("不允许反斜杠转义")
  count = tokenize(line, t)
  if (count > 0) check(t, 1, count, 0)
}
END {
  if (failed) exit 1
  if (block != "") fail("内嵌区块未闭合")
  if (management != 1 || client < 1) { print "缺少应用管理通道配置" > "/dev/stderr"; exit 1 }
  if (!has_route_nopull && seen_safeguard_count != req_safeguard_total) {
    print "缺少 route-nopull 或前置全部 " req_safeguard_total " 条 pull-filter 默认出口保护规则" > "/dev/stderr"
    exit 1
  }
}
