#!/bin/bash
# dsh-battle-tiers 构建：语法检查 + src → lib 拷贝 + 本地依赖 junction。
# 本插件是纯 ESM JavaScript，无需 tsc；运行时依赖只做 Node 解析链接。
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

# ── 1. 解析宿主安装目录里的 peer 依赖 ─────────────────────────────
CANDIDATES=(
  "${DSH_GLOBAL_NODE_MODULES:-}"
  "$HOME/.bun/install/global/node_modules"
  "$HOME/.npm-global/lib/node_modules"
  "/usr/lib/node_modules"
)
GLOBAL_NM=""
for candidate in "${CANDIDATES[@]}"; do
  if [ -n "$candidate" ] && [ -d "$candidate/@deepseek-ai/dsh-tools" ]; then
    GLOBAL_NM="$candidate"
    break
  fi
done

if [ -z "$GLOBAL_NM" ]; then
  echo "build: 找不到 @deepseek-ai/dsh-tools（可设置 DSH_GLOBAL_NODE_MODULES 指向 dsh 安装的 node_modules）" >&2
  exit 1
fi

mkdir -p node_modules/@deepseek-ai
link_dep() {
  local name="$1"
  local target="$GLOBAL_NM/$name"
  local link="node_modules/$name"
  if [ ! -e "$target" ]; then
    echo "build: 缺依赖 $target" >&2
    return 1
  fi
  if [ -e "$link" ] && [ ! -L "$link" ]; then
    return 0
  fi
  node -e "
    const fs = require('fs');
    const path = require('path');
    const link = path.resolve(process.argv[1]);
    const target = path.resolve(process.argv[2]);
    try { fs.rmSync(link, { recursive: true, force: true }); } catch {}
    fs.mkdirSync(path.dirname(link), { recursive: true });
    fs.symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir');
  " "$link" "$target"
}
link_dep "@deepseek-ai/dsh-tools"
link_dep "@deepseek-ai/schemastery"
link_dep "@deepseek-ai/cordis"

# ── 2. 语法检查 + 产物拷贝 ───────────────────────────────────────
for file in src/*.js; do
  node --check "$file"
done
mkdir -p lib
cp src/*.js lib/
echo "build: OK → lib/（依赖链接自 $GLOBAL_NM）"
