#!/usr/bin/env bash
# Build a release Agenta.app and package a distributable macOS .dmg installer.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SKIP_BUILD=0

usage() {
  cat <<'EOF'
Usage: package-mac.sh [--skip-build]
EOF
}

while [[ "$#" -gt 0 ]]; do
  case "$1" in
    --skip-build)
      SKIP_BUILD=1
      shift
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

APP_PATH="$ROOT/dist-mac/Agenta.app"
BUILD_ARGS=(--profile release --out "$APP_PATH")
if [[ "$SKIP_BUILD" -eq 1 ]]; then
  BUILD_ARGS+=(--skip-build)
fi
"$ROOT/scripts/build-mac-app.sh" "${BUILD_ARGS[@]}"

VERSION="$(/usr/bin/python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["version"])' "$ROOT/app/package.json")"
# The build host may be Intel even for an Apple Silicon release.
ARCH="$(lipo -archs "$APP_PATH/Contents/MacOS/Agenta")"
for binary in agentad agenta-mcp; do
  lipo "$APP_PATH/Contents/Resources/$binary" -verify_arch "$ARCH"
done
DMG_PATH="$ROOT/dist-mac/Agenta-${VERSION}-${ARCH}.dmg"

DMG_STAGE="$(mktemp -d "${TMPDIR:-/tmp}/agenta-dmg.XXXXXX")"
trap 'rm -rf "$DMG_STAGE"' EXIT

ditto "$APP_PATH" "$DMG_STAGE/Agenta.app"
ln -s /Applications "$DMG_STAGE/Applications"

rm -f "$DMG_PATH"
hdiutil create -volname "Agenta" -srcfolder "$DMG_STAGE" -ov -format UDZO "$DMG_PATH" >/dev/null

SIZE="$(du -sh "$DMG_PATH" | awk '{print $1}')"
echo "Packaged DMG: $DMG_PATH ($SIZE)"
echo "Tip for recipients on first open (unsigned ad-hoc build):"
echo "  xattr -cr /Applications/Agenta.app"
