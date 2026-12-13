#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

# Keep the development instance on this checkout's data and provider homes.
export AGENTA_HOME="${AGENTA_HOME:-$ROOT/.data}"
export AGENTA_PORT="${AGENTA_PORT:-4729}"
export AGENTA_USER_DATA="${AGENTA_USER_DATA:-$ROOT/.data/electron-profile}"
export CODEX_HOME="${CODEX_HOME:-$ROOT/.probe/codex-home}"
mkdir \
  -p \
  "$AGENTA_HOME" \
  "$AGENTA_USER_DATA" \
  "$CODEX_HOME"

if [[ ! -x "$ROOT/target/debug/agentad" ]]; then
  cat >&2 <<'USAGE'
agentad 还没构建，请先运行下面的命令。
cargo \
  build \
  -p agentad \
  -p agenta-mcp
USAGE
  exit 1
fi

if curl \
  -sf \
  "http://127.0.0.1:${AGENTA_PORT}/health" >/dev/null 2>&1; then
  echo "注意：127.0.0.1:${AGENTA_PORT} 已有 agentad，Electron 会复用它。"
  echo "如果要使用 ${AGENTA_HOME}，请先停掉旧 daemon。"
fi

echo "AGENTA_HOME=$AGENTA_HOME"
echo "AGENTA_PORT=$AGENTA_PORT"
echo "AGENTA_USER_DATA=$AGENTA_USER_DATA"
echo "CODEX_HOME=$CODEX_HOME"
cd "$ROOT/app"
exec \
  npm \
  run \
  dev
