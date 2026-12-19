#!/bin/sh
# 解析官方 release notes，输出 Snell 版本号。
# 用法:
#   sh resolve-version.sh <amd64|aarch64|i386>          单架构最新可用版本
#   sh resolve-version.sh --common <arch1> <arch2>      两个架构都可用的最新版本
#   sh resolve-version.sh --list <arch>                 列出该架构的全部可用版本
# 正式版和 beta/rc 一视同仁，只按新旧取最新；失败则退出非 0。
set -e

MAJOR=${SNELL_MAJOR:-6}
NOTES=${SNELL_NOTES_URL:-https://kb.nssurge.com/surge-knowledge-base/release-notes/snell.md}

list_for_arch() {
  curl -fsSL --max-time 20 "$NOTES" \
    | grep -oE "snell-server-v[0-9][0-9a-z.]*-linux-$1\.zip" \
    | sed -E 's/^snell-server-v//; s/-linux-.*$//' \
    | grep -E "^${MAJOR}\." | sort -u
}

# 正式版优先；rc/beta 只在其基线版本确实更新时才采用
pick_version() {
  VERSIONS=$1
  STABLE=$(printf '%s\n' "$VERSIONS" | grep -E '^[0-9.]+$' | sort -V | tail -1)
  PRE=$(printf '%s\n' "$VERSIONS" | grep -E '[^0-9.]' | sort -V | tail -1)
  if [ -z "$STABLE" ]; then
    V="$PRE"
  elif [ -z "$PRE" ]; then
    V="$STABLE"
  else
    PRE_BASE=$(printf '%s\n' "$PRE" | sed -E 's/[^0-9.].*//')
    NEWER=$(printf '%s\n%s\n' "$PRE_BASE" "$STABLE" | sort -V | tail -1)
    if [ "$NEWER" = "$PRE_BASE" ] && [ "$PRE_BASE" != "$STABLE" ]; then
      V="$PRE"
    else
      V="$STABLE"
    fi
  fi
  [ -n "$V" ] || { echo "ERROR: 无法解析 Snell 版本" >&2; return 1; }
  printf '%s\n' "$V"
}

case "${1:-}" in
  --common)
    A=${2:?用法: sh resolve-version.sh --common <arch1> <arch2>}
    B=${3:?用法: sh resolve-version.sh --common <arch1> <arch2>}
    TMP=$(mktemp -d)
    trap 'rm -rf "$TMP"' EXIT
    list_for_arch "$A" > "$TMP/a"
    list_for_arch "$B" > "$TMP/b"
    COMMON=$(comm -12 "$TMP/a" "$TMP/b")
    [ -n "$COMMON" ] || { echo "ERROR: 没有 ${A}/${B} 都可用的 v${MAJOR} 版本" >&2; exit 1; }
    pick_version "$COMMON"
    exit 0
    ;;
  --list)
    SA=${2:?用法: sh resolve-version.sh --list <arch>}
    list_for_arch "$SA"
    exit 0
    ;;
esac

SA=${1:?用法: sh resolve-version.sh '<amd64|aarch64|i386>'}
VERSIONS=$(list_for_arch "$SA")
[ -n "$VERSIONS" ] || { echo "ERROR: release notes 里没有 v${MAJOR} 的 ${SA} 下载包" >&2; exit 1; }
pick_version "$VERSIONS"
