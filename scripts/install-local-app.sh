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

mkdir -p "$TARGET_DIR"
DEST_APP="$TARGET_DIR/Agenta.app"
BUILD_OUT="$ROOT/dist-mac/Agenta.app"

BUILD_ARGS=(--profile "$PROFILE" --out "$BUILD_OUT")
if [[ "$SKIP_BUILD" -eq 1 ]]; then
  BUILD_ARGS+=(--skip-build)
fi
if [[ -n "$SIGN_IDENTITY" ]]; then
  BUILD_ARGS+=(--sign "$SIGN_IDENTITY")
fi
"$ROOT/scripts/build-mac-app.sh" "${BUILD_ARGS[@]}"

if pgrep -f "$DEST_APP" >/dev/null 2>&1; then
  echo "Stopping existing installed Agenta instance..."
  osascript -e 'tell application id "ai.agenticagenda.agenta" to quit' >/dev/null 2>&1 || true
  for _ in $(seq 1 20); do
    if ! pgrep -f "$DEST_APP/Contents/MacOS/Agenta" >/dev/null 2>&1; then
      break
    fi
    sleep 0.25
  done
  if pgrep -f "$DEST_APP/Contents/MacOS/Agenta" >/dev/null 2>&1; then
    pkill -TERM -f "$DEST_APP/Contents/MacOS/Agenta" 2>/dev/null || true
    sleep 0.5
  fi
  if pgrep -f "$DEST_APP/Contents/Resources/agentad" >/dev/null 2>&1; then
    pkill -TERM -f "$DEST_APP/Contents/Resources/agentad" 2>/dev/null || true
    for _ in $(seq 1 12); do
      if ! pgrep -f "$DEST_APP/Contents/Resources/agentad" >/dev/null 2>&1; then
        break
      fi
      sleep 0.25
    done
  fi
fi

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

echo "Installed: $DEST_APP ($PROFILE)"
if [[ "$NO_OPEN" -eq 0 ]]; then
  env -u ELECTRON_RUN_AS_NODE open -a "$DEST_APP"
  echo "Launched: $DEST_APP"
fi
