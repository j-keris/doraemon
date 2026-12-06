#!/bin/zsh -f
# Doraemon VPN helper. launchd starts one copy per connection (inetdCompatibility),
# as root, with stdin/stdout bound to /var/run/com.doraemon.vpn.sock, which is owned
# by the installing user with mode 0600.
#
# Protocol (one line each way, then OpenVPN stderr is streamed back):
#   client → CONNECT <base64 config>
#   helper → @@DORAEMON OK | @@DORAEMON ERR <message>
#   helper → ...openvpn stderr...
#   helper → @@DORAEMON EXIT <code>
# Closing the connection stops OpenVPN. OpenVPN itself also exits when its
# management-client socket closes.
emulate -R zsh
setopt no_unset pipe_fail
umask 077
export PATH=/usr/bin:/bin:/usr/sbin:/sbin
trap '' PIPE

here=${0:A:h}
# Keep OpenSSL away from Homebrew's user-writable config and provider modules.
export OPENSSL_CONF=$here/openssl.cnf OPENSSL_MODULES=$here/empty OPENSSL_ENGINES=$here/empty
fail() { print -r -- "@@DORAEMON ERR $1"; exit 1 }

work=$(/usr/bin/mktemp -d -t doraemon-vpn) || fail '无法创建临时目录'
trap '/bin/rm -rf -- "$work"' EXIT

IFS= read -r -t 30 request || fail '未收到连接请求'
[[ $request == 'CONNECT '* ]] || fail '无效请求'
payload=${request#CONNECT }
(( ${#payload} <= 8388608 )) || fail '配置过大'
[[ $payload =~ '^[A-Za-z0-9+/]+={0,2}$' ]] || fail '配置编码无效'
print -rn -- "$payload" | /usr/bin/base64 -D > "$work/c" 2>/dev/null || fail '配置解码失败'
nul_count=$(LC_ALL=C /usr/bin/tr -cd '\0' < "$work/c" | /usr/bin/wc -c) || fail '配置校验失败'
(( nul_count == 0 )) || fail '配置包含非法空字节'

message=$(LC_ALL=C /usr/bin/awk -f "$here/validate.awk" "$work/c" 2>&1) || fail "${message:-配置未通过校验}"

# Verify management Unix socket path and parent directory (reject symlinks, wrong owner, or unsafe permissions).
mgmt_path=$(LC_ALL=C /usr/bin/awk '
  {
    line = $0
    sub(/\r$/, "", line)
    gsub(/^[ \t]+|[ \t]+$/, "", line)
    if (block != "") { if (line == "</" block ">") block = ""; next }
    if (line ~ /^<[a-z0-9-]+>$/) { block = substr(line, 2, length(line) - 2); next }
    if (line ~ /^(--)?management[ \t]+/) {
      sub(/^(--)?management[ \t]+/, "", line)
      sub(/[ \t]+unix$/, "", line)
      if (line ~ /^".*"$/ || line ~ /^'\''.*'\''$/) line = substr(line, 2, length(line) - 2)
      print line
      exit 0
    }
  }
' "$work/c")
[[ -n $mgmt_path && $mgmt_path == /*/dvpn-*/m && $mgmt_path != *..* ]] || fail 'management 套接字路径无效'
mgmt_dir=${mgmt_path:h}
[[ ! -L $mgmt_dir && -d $mgmt_dir ]] || fail 'management 套接字目录不存在或为符号链接'
[[ ! -L $mgmt_path && -S $mgmt_path ]] || fail 'management 套接字不存在或为符号链接'

if (( EUID == 0 )) && [[ -S /var/run/com.doraemon.vpn.sock ]]; then
  expected_uid=$(/usr/bin/stat -f '%u' -- /var/run/com.doraemon.vpn.sock) || fail '无法校验调用用户身份'
else
  expected_uid=$EUID
fi

dir_uid=$(/usr/bin/stat -f '%u' -- "$mgmt_dir") || fail '无法读取 management 目录属主'
dir_mode=$(/usr/bin/stat -f '%Mp%Lp' -- "$mgmt_dir") || fail '无法读取 management 目录权限'
[[ $dir_uid == "$expected_uid" ]] || fail 'management 套接字目录属主不匹配'
(( (8#$dir_mode & 8#7777) == 8#0700 )) || fail 'management 套接字目录权限必须为 0700'

sock_uid=$(/usr/bin/stat -f '%u' -- "$mgmt_path") || fail '无法读取 management 套接字属主'
sock_mode=$(/usr/bin/stat -f '%Lp' -- "$mgmt_path") || fail '无法读取 management 套接字权限'
[[ $sock_uid == "$expected_uid" ]] || fail 'management 套接字属主不匹配'
(( (8#$sock_mode & 8#002) == 0 )) || fail 'management 套接字不能对其他用户可写'

anc=${mgmt_dir:h}
while [[ $anc != '/' && -n $anc ]]; do
  if [[ -L $anc ]]; then
    anc_uid=$(/usr/bin/stat -f '%u' -- "$anc") || fail '无法校验父目录符号链接'
    [[ $anc_uid == 0 && ( $anc == '/var' || $anc == '/tmp' ) ]] || fail 'management 父目录包含非法符号链接'
  elif [[ -d $anc ]]; then
    anc_mode=$(/usr/bin/stat -f '%Mp%Lp' -- "$anc") || fail '无法校验父目录权限'
    if (( (8#$anc_mode & 8#002) != 0 && (8#$anc_mode & 8#1000) == 0 )); then
      fail 'management 父目录不能为无 sticky 位的全局可写目录'
    fi
  else
    fail 'management 父目录无效'
  fi
  anc=${anc:h}
done
real_mgmt_dir=${mgmt_dir:A}
case "$real_mgmt_dir" in
  /private/var/folders/*/dvpn-*|/private/tmp/dvpn-*) ;;
  *) fail 'management 套接字不在允许的临时目录内' ;;
esac

print -r -- '@@DORAEMON OK'

exec 3<&0
"$here/bin/openvpn" --config "$work/c" --errors-to-stderr </dev/null 2>&1 >/dev/null &
pid=$!
# Client disconnect (EOF) stops OpenVPN.
{ /bin/cat <&3 >/dev/null; kill -TERM $pid 2>/dev/null } &
watcher=$!
exec 3<&-

wait $pid
code=$?
/usr/bin/pkill -P $watcher 2>/dev/null
kill $watcher 2>/dev/null
print -r -- "@@DORAEMON EXIT $code"
