#!/bin/zsh -f
# Remove the Doraemon VPN helper (run as root via the macOS admin prompt).
emulate -R zsh
setopt no_unset pipe_fail
export PATH=/usr/bin:/bin:/usr/sbin:/sbin

(( EUID == 0 )) || { print -u2 '需要管理员权限'; exit 1 }
[[ ! -L /Library/PrivilegedHelperTools && ! -L /Library/LaunchDaemons ]] || { print -u2 '系统目录异常'; exit 1 }
label=com.doraemon.vpn
launchctl bootout system/$label 2>/dev/null
rm -f -- /Library/LaunchDaemons/$label.plist /var/run/$label.sock
rm -rf -- /Library/PrivilegedHelperTools/$label
exit 0
