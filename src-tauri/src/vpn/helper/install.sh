#!/bin/zsh -f
# Install the Doraemon VPN helper (run once as root via the macOS admin prompt).
#
#   /Library/PrivilegedHelperTools/com.doraemon.vpn/   root-owned helper, validator,
#                                                      OpenVPN copy and its dylibs
#   /Library/LaunchDaemons/com.doraemon.vpn.plist      on-demand socket daemon
#   /var/run/com.doraemon.vpn.sock                     owned by <uid>, mode 0600
#
# Usage: install.sh <uid> <openvpn binary> <helper version> [expected sha256]
emulate -R zsh
setopt err_exit no_unset pipe_fail
umask 022
export PATH=/usr/bin:/bin:/usr/sbin:/sbin

(( EUID == 0 )) || { print -u2 '需要管理员权限'; exit 1 }
(( $# >= 3 && $# <= 4 )) || { print -u2 '参数数量无效'; exit 1 }
uid=$1 src=$2 version=$3 expected_sha=${4:-}
[[ $uid == <1-> && $version =~ '^[A-Za-z0-9.]+$' ]] || { print -u2 '参数无效'; exit 1 }
if [[ -n $expected_sha ]]; then
  [[ $expected_sha =~ '^[0-9a-f]{64}$' ]] || { print -u2 '预期 SHA-256 参数无效'; exit 1 }
fi
case "$src" in
  /opt/homebrew/sbin/openvpn|/opt/homebrew/bin/openvpn|/usr/local/sbin/openvpn|/usr/local/bin/openvpn) ;;
  *) print -u2 '不支持的 OpenVPN 二进制路径'; exit 1 ;;
esac
[[ -x $src ]] || { print -u2 'OpenVPN 二进制不可执行'; exit 1 }
resolved_src=${src:A}
case "$resolved_src" in
  /opt/homebrew/*|/usr/local/*|/opt/local/*) ;;
  *) print -u2 'OpenVPN 解析路径不在允许的白名单目录内'; exit 1 ;;
esac
[[ ! -L $resolved_src && -f $resolved_src && -x $resolved_src ]] || { print -u2 'OpenVPN 解析目标必须为可执行的常规文件'; exit 1 }
here=${0:A:h}
for req_file in bundle-openvpn.zsh helper.zsh validate.awk; do
  [[ ! -L "$here/$req_file" && -f "$here/$req_file" ]] || { print -u2 "安装脚本缺失或为符号链接: $req_file"; exit 1 }
done
label=com.doraemon.vpn
dest=/Library/PrivilegedHelperTools/$label
plist=/Library/LaunchDaemons/$label.plist
sock=/var/run/$label.sock

[[ ! -L /Library/PrivilegedHelperTools && ! -L /Library/LaunchDaemons ]] || { print -u2 '系统安装目录异常'; exit 1 }
mkdir -p /Library/PrivilegedHelperTools
stage=$(umask 077 && mktemp -d "/Library/PrivilegedHelperTools/.$label.XXXXXX")
trap 'rm -rf -- "$stage"' EXIT

if [[ -n $expected_sha ]]; then
  /bin/zsh -f "$here/bundle-openvpn.zsh" "$resolved_src" "$stage" "$expected_sha" >/dev/null
else
  /bin/zsh -f "$here/bundle-openvpn.zsh" "$resolved_src" "$stage" >/dev/null
fi
cp -- "$here/helper.zsh" "$here/validate.awk" "$stage/"
# OpenSSL must not read Homebrew's user-writable openssl.cnf / provider modules as root.
mkdir "$stage/empty"
: > "$stage/openssl.cnf"
print -r -- "$version" > "$stage/VERSION"
chown -R root:wheel "$stage"
chmod 755 "$stage" "$stage/bin" "$stage/lib" "$stage/empty" "$stage/bin/openvpn"
chmod 644 "$stage/helper.zsh" "$stage/validate.awk" "$stage/openssl.cnf" "$stage/VERSION" "$stage"/lib/*(N.)

launchctl bootout system/$label 2>/dev/null || true
rm -rf -- "$dest"
mv "$stage" "$dest"
trap - EXIT

cat > "$plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$label</string>
  <key>ProgramArguments</key>
  <array><string>/bin/zsh</string><string>-f</string><string>$dest/helper.zsh</string></array>
  <key>inetdCompatibility</key><dict><key>Wait</key><false/></dict>
  <key>Sockets</key>
  <dict>
    <key>Listeners</key>
    <dict>
      <key>SockPathName</key><string>$sock</string>
      <key>SockPathMode</key><integer>384</integer>
      <key>SockPathOwner</key><integer>$uid</integer>
      <key>SockPathGroup</key><integer>0</integer>
    </dict>
  </dict>
</dict>
</plist>
EOF
chown root:wheel "$plist"
chmod 644 "$plist"
rm -f -- "$sock"
launchctl bootstrap system "$plist"

for _ in {1..30}; do [[ -S $sock ]] && exit 0; sleep 0.1; done
print -u2 'VPN 服务已安装但套接字未创建，请查看 Console 中 com.doraemon.vpn 的日志'
exit 1
