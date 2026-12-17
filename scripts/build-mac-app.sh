#!/usr/bin/env bash
# Assemble a standalone macOS Agenta.app bundle from Electron.app + app/dist + agentad + agenta-mcp.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PROFILE="release"
OUT_PATH="$ROOT/dist-mac/Agenta.app"
SKIP_BUILD=0
SIGN_IDENTITY="${AGENTA_CODESIGN_IDENTITY:-}"

usage() {
  cat <<'EOF'
Usage: build-mac-app.sh [--profile debug|release] [--out <path>] [--skip-build] [--sign <identity>]
EOF
}

while [[ "$#" -gt 0 ]]; do
  case "$1" in
    --profile)
      if [[ "$#" -lt 2 ]]; then
        echo "ERROR: --profile requires debug or release" >&2
        exit 2
      fi
      PROFILE="$2"
      shift 2
      ;;
    --out)
      if [[ "$#" -lt 2 ]]; then
        echo "ERROR: --out requires a path" >&2
        exit 2
      fi
      OUT_PATH="$2"
      shift 2
      ;;
    --skip-build)
      SKIP_BUILD=1
      shift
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

if [[ "$PROFILE" != "debug" && "$PROFILE" != "release" ]]; then
  echo "ERROR: --profile must be debug or release (got: $PROFILE)" >&2
  exit 2
fi

ELECTRON_APP="$ROOT/app/node_modules/electron/dist/Electron.app"
if [[ ! -d "$ELECTRON_APP" ]]; then
  echo "ERROR: Electron.app not found at $ELECTRON_APP. Run: ./scripts/ensure-worktree-deps.sh (or npm --prefix app ci)" >&2
  exit 1
fi

if [[ "$SKIP_BUILD" -eq 0 ]]; then
  if [[ "$PROFILE" == "release" ]]; then
    echo "Building release agentad & agenta-mcp..."
    (cd "$ROOT" && cargo build --release --locked -p agentad -p agenta-mcp)
  else
    echo "Building debug agentad & agenta-mcp..."
    (cd "$ROOT" && cargo build --locked -p agentad -p agenta-mcp)
  fi
  echo "Building frontend (app/dist)..."
  npm --prefix "$ROOT/app" run build
fi

BIN_DIR="$ROOT/target/${CARGO_BUILD_TARGET:+$CARGO_BUILD_TARGET/}$PROFILE"
AGENTAD_BIN="$BIN_DIR/agentad"
MCP_BIN="$BIN_DIR/agenta-mcp"
DIST_INDEX="$ROOT/app/dist/index.html"
ICON_FILE="$ROOT/app/assets/brand/AppIcon.icns"

for req in "$AGENTAD_BIN" "$MCP_BIN" "$DIST_INDEX" "$ICON_FILE"; do
  if [[ ! -e "$req" ]]; then
    echo "ERROR: missing required build artifact: $req" >&2
    exit 1
  fi
done

STAGING="$(mktemp -d "${TMPDIR:-/tmp}/agenta-mac-app.XXXXXX")"
trap 'rm -rf "$STAGING"' EXIT
STAGE_APP="$STAGING/Agenta.app"

echo "Staging Agenta.app ($PROFILE)..."
ditto "$ELECTRON_APP" "$STAGE_APP"

mv "$STAGE_APP/Contents/MacOS/Electron" "$STAGE_APP/Contents/MacOS/Agenta"

/usr/bin/python3 - "$ROOT/app/package.json" "$STAGE_APP" <<'PY'
import json
import os
import plistlib
import shutil
import sys

pkg_path, stage_app = sys.argv[1], sys.argv[2]
with open(pkg_path, "r", encoding="utf-8") as f:
    pkg = json.load(f)
version = pkg.get("version", "0.1.0")

# Update main app Info.plist
main_plist_path = os.path.join(stage_app, "Contents", "Info.plist")
with open(main_plist_path, "rb") as f:
    main_plist = plistlib.load(f)

main_plist["CFBundleName"] = "Agenta"
main_plist["CFBundleDisplayName"] = "Agenta"
main_plist["CFBundleExecutable"] = "Agenta"
main_plist["CFBundleIdentifier"] = "ai.agenticagenda.agenta"
main_plist["CFBundleIconFile"] = "AppIcon.icns"
main_plist["CFBundleShortVersionString"] = version
main_plist["CFBundleVersion"] = version
main_plist["LSMinimumSystemVersion"] = "13.0"
main_plist["CFBundleURLTypes"] = [
    {
        "CFBundleURLName": "Agenta URL",
        "CFBundleURLSchemes": ["agenta"],
    }
]
main_plist.pop("ElectronAsarIntegrity", None)

with open(main_plist_path, "wb") as f:
    plistlib.dump(main_plist, f)

# Rename and update the 4 Electron helper apps
frameworks_dir = os.path.join(stage_app, "Contents", "Frameworks")
helpers = [
    ("Electron Helper", "Agenta Helper", "ai.agenticagenda.agenta.helper"),
    ("Electron Helper (GPU)", "Agenta Helper (GPU)", "ai.agenticagenda.agenta.helper.GPU"),
    ("Electron Helper (Plugin)", "Agenta Helper (Plugin)", "ai.agenticagenda.agenta.helper.Plugin"),
    ("Electron Helper (Renderer)", "Agenta Helper (Renderer)", "ai.agenticagenda.agenta.helper.Renderer"),
]

for old_name, new_name, bundle_id in helpers:
    old_app = os.path.join(frameworks_dir, f"{old_name}.app")
    new_app = os.path.join(frameworks_dir, f"{new_name}.app")
    if not os.path.isdir(old_app):
        raise RuntimeError(f"Expected helper app not found: {old_app}")
    shutil.move(old_app, new_app)

    old_exe = os.path.join(new_app, "Contents", "MacOS", old_name)
    new_exe = os.path.join(new_app, "Contents", "MacOS", new_name)
    if not os.path.isfile(old_exe):
        raise RuntimeError(f"Expected helper executable not found: {old_exe}")
    shutil.move(old_exe, new_exe)

    helper_plist_path = os.path.join(new_app, "Contents", "Info.plist")
    with open(helper_plist_path, "rb") as f:
        helper_plist = plistlib.load(f)
    helper_plist["CFBundleName"] = new_name
    helper_plist["CFBundleExecutable"] = new_name
    helper_plist["CFBundleIdentifier"] = bundle_id
    with open(helper_plist_path, "wb") as f:
        plistlib.dump(helper_plist, f)
PY

rm -f "$STAGE_APP/Contents/Resources/electron.icns" "$STAGE_APP/Contents/Resources/default_app.asar"
cp "$ICON_FILE" "$STAGE_APP/Contents/Resources/AppIcon.icns"

APP_RES="$STAGE_APP/Contents/Resources/app"
mkdir -p \
  "$APP_RES/src/lib" \
  "$APP_RES/assets/brand"

cp "$ROOT/app/package.json" "$APP_RES/package.json"
ditto "$ROOT/app/dist" "$APP_RES/dist"
ditto "$ROOT/app/electron" "$APP_RES/electron"
cp "$ROOT/app/src/lib/messages.en.json" "$APP_RES/src/lib/messages.en.json"
for brand_file in trayTemplate.png trayTemplate@2x.png icon.png icon-dark.png AppIcon.icns; do
  if [[ -f "$ROOT/app/assets/brand/$brand_file" ]]; then
    cp "$ROOT/app/assets/brand/$brand_file" "$APP_RES/assets/brand/$brand_file"
  fi
done

cp "$AGENTAD_BIN" "$STAGE_APP/Contents/Resources/agentad"
cp "$MCP_BIN" "$STAGE_APP/Contents/Resources/agenta-mcp"
chmod 755 "$STAGE_APP/Contents/Resources/agentad" "$STAGE_APP/Contents/Resources/agenta-mcp"

xattr -cr "$STAGE_APP" 2>/dev/null || true

resolve_codesign_identity() {
  if [[ -n "$SIGN_IDENTITY" ]]; then
    printf '%s' "$SIGN_IDENTITY"
    return 0
  fi
  local identities
  identities="$(security find-identity -v -p codesigning 2>/dev/null || true)"
  if printf '%s\n' "$identities" | grep -q '"Agenta Local Dev"'; then
    printf '%s' "Agenta Local Dev"
    return 0
  fi
  local apple_dev
  apple_dev="$(printf '%s\n' "$identities" | sed -n 's/^[[:space:]]*[0-9]*) [A-F0-9]* "\(.*Apple Development[^"]*\)"/\1/p' | head -n 1)"
  if [[ -n "$apple_dev" ]]; then
    printf '%s' "$apple_dev"
    return 0
  fi
  printf '%s' "-"
}

RESOLVED_SIGN_IDENTITY="$(resolve_codesign_identity)"
if [[ "$RESOLVED_SIGN_IDENTITY" == "-" ]]; then
  echo "Ad-hoc signing Agenta.app..."
  echo "Tip: run ./scripts/setup-local-signing.sh once so macOS TCC preserves Documents/Desktop folder permissions across rebuilds."
else
  echo "Signing Agenta.app with identity: $RESOLVED_SIGN_IDENTITY"
fi
if [[ -x "$STAGE_APP/Contents/Resources/agentad" ]]; then
  codesign --force --sign "$RESOLVED_SIGN_IDENTITY" --identifier "ai.agenticagenda.agenta.agentad" "$STAGE_APP/Contents/Resources/agentad"
fi
if [[ -x "$STAGE_APP/Contents/Resources/agenta-mcp" ]]; then
  codesign --force --sign "$RESOLVED_SIGN_IDENTITY" --identifier "ai.agenticagenda.agenta.mcp" "$STAGE_APP/Contents/Resources/agenta-mcp"
fi
codesign --force --deep --sign "$RESOLVED_SIGN_IDENTITY" "$STAGE_APP"
codesign --verify --deep --strict "$STAGE_APP"

mkdir -p "$(dirname "$OUT_PATH")"
rm -rf "$OUT_PATH"
mv "$STAGE_APP" "$OUT_PATH"
echo "Built macOS bundle: $OUT_PATH"
