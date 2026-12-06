#!/bin/zsh -f
# Copy an OpenVPN binary and its non-system dylibs into <stage>/bin and <stage>/lib,
# rewrite load paths to @loader_path and ad-hoc re-sign.
#
# Homebrew files are writable by the user; the helper must only ever execute
# root-owned copies, otherwise any user process could swap the binary or a
# dylib and get root through the helper.
#
# Usage: bundle-openvpn.zsh <resolved openvpn binary> <stage dir> [expected sha256]
# // shortcut: 本地开发与 Homebrew 环境缺少 Apple Developer ID 签名/公证的内置 OpenVPN 二进制，
# //           此处校验源路径白名单/权限/已有签名与 SHA-256 后复制到 root 目录并 ad-hoc 重签；
# //           正式发布构建应替换为 Developer ID 签名公证的内置 OpenVPN 或启用 SMAppService。
emulate -R zsh
setopt err_exit no_unset pipe_fail
export PATH=/usr/bin:/bin:/usr/sbin:/sbin

(( $# >= 2 && $# <= 3 )) || { print -u2 "用法: $0 <openvpn> <stage> [expected_sha256]"; exit 1 }
src=$1 stage=$2 expected_sha=${3:-}
[[ -n $src && -n $stage && ! -L $stage && -d $stage ]] || { print -u2 "用法: $0 <openvpn> <stage> [expected_sha256]"; exit 1 }
if [[ -n $expected_sha ]]; then
  [[ $expected_sha =~ '^[0-9a-f]{64}$' ]] || { print -u2 '预期 SHA-256 格式无效'; exit 1 }
fi
xcrun --find install_name_tool >/dev/null 2>&1 || { print -u2 '缺少 Xcode Command Line Tools，请先运行 xcode-select --install'; exit 1 }

assert_not_group_other_writable() {
  local target=$1 info perm gid
  info=$(/usr/bin/stat -f '%Lp %g' -- "$target") || { print -u2 "无法读取权限: $target"; exit 1 }
  perm=${info%% *}
  gid=${info##* }
  # Homebrew on macOS sets prefix dirs (e.g. /usr/local/Cellar) to 775 owned by <user>:admin (gid 80).
  (( (8#$perm & 8#002) == 0 )) || { print -u2 "拒绝 other 可写路径: $target (mode $perm)"; exit 1 }
  if (( (8#$perm & 8#020) != 0 )) && [[ $gid != 0 && $gid != 80 ]]; then
    print -u2 "拒绝非管理员组可写路径: $target (mode $perm, gid $gid)"
    exit 1
  fi
}

assert_allowed_prefix() {
  local p=$1 allow_sys=$2
  case "$p" in
    */../*|*/..|../*|..) print -u2 "拒绝包含路径穿越的路径: $p"; exit 1 ;;
    /opt/homebrew/*|/usr/local/*|/opt/local/*) return 0 ;;
    /usr/lib/*|/System/*)
      (( allow_sys == 1 )) && return 0
      ;;
  esac
  print -u2 "拒绝非允许目录内的文件: $p"
  exit 1
}

verify_existing_signature() {
  local target=$1
  # Verify strictly whenever the source Mach-O carries a code signature (including arm64 ad-hoc bottles).
  if /usr/bin/codesign -dv -- "$target" >/dev/null 2>&1; then
    /usr/bin/codesign --verify --strict -- "$target" >/dev/null 2>&1 || {
      print -u2 "二进制签名校验失败: $target"
      exit 1
    }
  fi
}

validate_source_file() {
  local raw=$1 allow_symlink=$2 allow_sys=$3 real cur
  [[ $raw == /* ]] || { print -u2 "不支持的相对路径: $raw"; exit 1 }
  assert_allowed_prefix "$raw" "$allow_sys"
  if (( allow_symlink == 0 )) && [[ -L $raw ]]; then
    print -u2 "拒绝符号链接二进制: $raw"
    exit 1
  fi
  real=${raw:A}
  assert_allowed_prefix "$real" "$allow_sys"
  [[ ! -L $real && -f $real ]] || { print -u2 "目标不是常规文件: $real"; exit 1 }
  assert_not_group_other_writable "$real"
  cur=${real:h}
  while [[ $cur != '/' && -n $cur ]]; do
    assert_not_group_other_writable "$cur"
    case "$cur" in
      /opt/homebrew|/usr/local|/opt/local|/usr/lib|/System) break ;;
    esac
    cur=${cur:h}
  done
  verify_existing_signature "$real"
  REPLY=$real
}

validate_source_file "$src" 0 0
real_src=$REPLY
[[ -x $real_src ]] || { print -u2 'OpenVPN 二进制不可执行'; exit 1 }

mkdir -p "$stage/bin" "$stage/lib"
# Copy into root-owned stage BEFORE hashing to prevent post-check TOCTOU swaps.
cp -- "$real_src" "$stage/bin/openvpn"
chmod 755 "$stage/bin/openvpn"
if [[ -n $expected_sha ]]; then
  actual_sha=$(/usr/bin/shasum -a 256 -- "$stage/bin/openvpn" | /usr/bin/awk '{print $1}')
  [[ $actual_sha == "$expected_sha" ]] || { print -u2 'OpenVPN 二进制 SHA-256 校验失败，可能已被篡改'; exit 1 }
fi

typeset -A seen_dep
queue=("$stage/bin/openvpn")
while (( $#queue )); do
  file=$queue[1]
  shift queue
  [[ $file == "$stage/bin/"* ]] && prefix='@loader_path/../lib' || prefix='@loader_path'
  self=$(otool -D "$file" | tail -n +2)
  for dep in ${(f)"$(otool -L "$file" | tail -n +2 | awk '{print $1}')"}; do
    [[ -z $dep || $dep == "$self" ]] && continue
    [[ $dep != */../* && $dep != */.. && $dep != ../* && $dep != .. ]] || { print -u2 "拒绝包含路径穿越的依赖: $dep"; exit 1 }
    [[ $dep == /usr/lib/* || $dep == /System/* ]] && continue
    [[ $dep == /* ]] || { print -u2 "不支持的依赖路径: $dep"; exit 1 }
    # Allow intra-prefix Homebrew symlinks (e.g. /opt/homebrew/opt/... -> /opt/homebrew/Cellar/...)
    # while blocking any symlink escaping outside the allowed directories.
    validate_source_file "$dep" 1 0
    real_dep=$REPLY
    base=${dep:t}
    [[ -n $base && $base != '.' && $base != '..' && $base != */* ]] || { print -u2 "无效依赖文件名: $dep"; exit 1 }
    if [[ -n ${seen_dep[$base]:-} && ${seen_dep[$base]} != "$real_dep" ]]; then
      print -u2 "动态库文件名冲突: $base (${seen_dep[$base]} vs $real_dep)"
      exit 1
    fi
    if [[ ! -e $stage/lib/$base ]]; then
      cp -- "$real_dep" "$stage/lib/$base"
      chmod 644 "$stage/lib/$base"
      verify_existing_signature "$stage/lib/$base"
      install_name_tool -id "@loader_path/$base" "$stage/lib/$base" 2>/dev/null
      seen_dep[$base]=$real_dep
      queue+=("$stage/lib/$base")
    fi
    install_name_tool -change "$dep" "$prefix/$base" "$file" 2>/dev/null
  done
done

# Include all regular files under lib/ (not only *.dylib) so Mach-O shared libraries without .dylib suffix are signed and checked.
for file in "$stage"/lib/*(N.) "$stage/bin/openvpn"; do
  codesign --force --sign - "$file" 2>/dev/null
done

# Fail if anything still points outside the system or the bundle.
if otool -L "$stage/bin/openvpn" "$stage"/lib/*(N.) | awk 'NR>0 && /^\t/ {print $1}' | grep -vE '^(/usr/lib/|/System/|@loader_path/)'; then
  print -u2 '依赖路径重写不完整'
  exit 1
fi
ver_out=$(OPENSSL_CONF=/dev/null OPENSSL_MODULES=/nonexistent OPENSSL_ENGINES=/nonexistent "$stage/bin/openvpn" --version)
print -r -- "${ver_out%%$'\n'*}"
