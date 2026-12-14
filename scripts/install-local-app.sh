#!/usr/bin/env bash
# Build and install Agenta.app to /Applications (or ~/Applications) for everyday local use.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PROFILE="debug"
SKIP_BUILD=0
NO_OPEN=0
TARGET_DIR=""
SIGN_IDENTITY="${AGENTA_CODESIGN_IDENTITY:-}"

usage() {
  cat <<'EOF'
Usage: install-local-app.sh [--release] [--skip-build] [--no-open] [--target <dir>] [--sign <identity>]
EOF
}

while [[ "$#" -gt 0 ]]; do
  case "$1" in
    --release)
      PROFILE="release"
      shift
      ;;
    --skip-build)
      SKIP_BUILD=1
      shift
      ;;
    --no-open)
      NO_OPEN=1
      shift
      ;;
    --target)
      if [[ "$#" -lt 2 ]]; then
        echo "ERROR: --target requires a directory" >&2
        exit 2
      fi
      TARGET_DIR="$2"
      shift 2
      ;;
    --sign)
      if [[ "$#" -lt 2 ]]; then
        echo "ERROR: --sign requires a signing identity" >&2
        exit 2
      fi
      SIGN_IDENTITY="$2"
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

if [[ -z "$TARGET_DIR" ]]; then
  if [[ -w "/Applications" ]]; then
    TARGET_DIR="/Applications"
  else
    TARGET_DIR="$HOME/Applications"
  fi
fi

TARGET_DIR="${TARGET_DIR%/}"
mkdir -p "$TARGET_DIR"
DEST_APP="$TARGET_DIR/Agenta.app"
BUILD_OUT="$ROOT/dist-mac/Agenta.app"

find_pids() {
  local mode="$1"
  local target="$2"
  ps -axo pid=,command= | TARGET="$target" MODE="$mode" awk '
    BEGIN { target = ENVIRON["TARGET"]; mode = ENVIRON["MODE"]; n = length(target) }
    {
      line = $0
      sub(/^[[:space:]]*[0-9]+[[:space:]]+/, "", line)
      if (mode == "exact") {
        if (line == target || substr(line, 1, n + 1) == target " ") print $1
      } else {
        if (substr(line, 1, n) == target) print $1
      }
    }
  '
}

stop_processes() {
  local mode="$1"
  local target="$2"
  local label="$3"
  local term_ticks="$4"
  local kill_ticks="$5"
  local pids
  pids="$(find_pids "$mode" "$target" | tr '\n' ' ' | sed 's/[[:space:]]*$//')"
  if [[ -z "$pids" ]]; then
    return 0
  fi
  echo "Stopping existing $label ($pids)..."
  # shellcheck disable=SC2086
  kill -TERM $pids 2>/dev/null || true
  for _ in $(seq 1 "$term_ticks"); do
    pids="$(find_pids "$mode" "$target" | tr '\n' ' ' | sed 's/[[:space:]]*$//')"
    if [[ -z "$pids" ]]; then
      return 0
    fi
    sleep 0.25
  done
  echo "Force-stopping $label ($pids)..."
  # shellcheck disable=SC2086
  kill -KILL $pids 2>/dev/null || true
  for _ in $(seq 1 "$kill_ticks"); do
    pids="$(find_pids "$mode" "$target" | tr '\n' ' ' | sed 's/[[:space:]]*$//')"
    if [[ -z "$pids" ]]; then
      return 0
    fi
    sleep 0.25
  done
  echo "ERROR: $label still running ($pids)" >&2
  return 1
}

BUILD_ARGS=(--profile "$PROFILE" --out "$BUILD_OUT")
if [[ "$SKIP_BUILD" -eq 1 ]]; then
  BUILD_ARGS+=(--skip-build)
fi
if [[ -n "$SIGN_IDENTITY" ]]; then
  BUILD_ARGS+=(--sign "$SIGN_IDENTITY")
fi
"$ROOT/scripts/build-mac-app.sh" "${BUILD_ARGS[@]}"

stop_processes exact "$DEST_APP/Contents/MacOS/Agenta" "Agenta" 16 12
stop_processes exact "$DEST_APP/Contents/Resources/agentad" "agentad" 20 12
stop_processes prefix "$DEST_APP/Contents/Frameworks/Agenta Helper" "Agenta Helper" 8 12

TMP_DEST="$(mktemp -d "$TARGET_DIR/.Agenta.installing.XXXXXX")"
cleanup_tmp() {
  rm -rf "$TMP_DEST" 2>/dev/null || true
}
trap cleanup_tmp EXIT

STAGE_DEST="$TMP_DEST/Agenta.app"
ditto "$BUILD_OUT" "$STAGE_DEST"
rm -rf "$DEST_APP"
mv "$STAGE_DEST" "$DEST_APP"
xattr -cr "$DEST_APP" 2>/dev/null || true
touch "$DEST_APP"
LSREGISTER="/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister"
if [[ -x "$LSREGISTER" ]]; then
  "$LSREGISTER" -f "$DEST_APP" >/dev/null 2>&1 || true
fi

echo "Installed: $DEST_APP ($PROFILE)"
if [[ "$NO_OPEN" -eq 0 ]]; then
  env -u ELECTRON_RUN_AS_NODE open -a "$DEST_APP"
  new_pid=""
  for _ in $(seq 1 20); do
    new_pid="$(find_pids exact "$DEST_APP/Contents/MacOS/Agenta" | head -n 1 || true)"
    if [[ -n "$new_pid" ]]; then
      break
    fi
    sleep 0.25
  done
  if [[ -z "$new_pid" ]]; then
    env -u ELECTRON_RUN_AS_NODE open -n -a "$DEST_APP"
    for _ in $(seq 1 20); do
      new_pid="$(find_pids exact "$DEST_APP/Contents/MacOS/Agenta" | head -n 1 || true)"
      if [[ -n "$new_pid" ]]; then
        break
      fi
      sleep 0.25
    done
  fi
  if [[ -z "$new_pid" ]]; then
    echo "ERROR: failed to launch $DEST_APP" >&2
    exit 1
  fi
  echo "Launched: $DEST_APP (pid $new_pid)"
fi
