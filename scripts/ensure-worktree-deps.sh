#!/usr/bin/env bash
# Ensure app/node_modules and Electron.app exist in the current checkout or git worktree.
set -euo pipefail

ROOT="$(git rev-parse --show-toplevel 2>/dev/null || (cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd))"
ROOT="$(cd "$ROOT" && pwd -P)"
APP_DIR="$ROOT/app"
ELECTRON_APP="$APP_DIR/node_modules/electron/dist/Electron.app"
ELECTRON_PATH_TXT="$APP_DIR/node_modules/electron/path.txt"

if [[ -d "$ELECTRON_APP" && -f "$ELECTRON_PATH_TXT" ]]; then
  echo "Worktree deps already ready: $ELECTRON_APP"
  exit 0
fi

GIT_COMMON_DIR="$(git -C "$ROOT" rev-parse --path-format=absolute --git-common-dir 2>/dev/null || true)"
MAIN_ROOT=""
if [[ -n "$GIT_COMMON_DIR" && "$(basename "$GIT_COMMON_DIR")" == ".git" ]]; then
  CANDIDATE_ROOT="$(cd "$(dirname "$GIT_COMMON_DIR")" 2>/dev/null && pwd -P || true)"
  if [[ -n "$CANDIDATE_ROOT" && "$CANDIDATE_ROOT" != "$ROOT" && -d "$CANDIDATE_ROOT/app" ]]; then
    MAIN_ROOT="$CANDIDATE_ROOT"
  fi
fi

# Fast Path A: fresh worktree whose package-lock matches the main checkout.
if [[ ! -e "$APP_DIR/node_modules" && -n "$MAIN_ROOT" ]] &&
   [[ -d "$MAIN_ROOT/app/node_modules/electron/dist/Electron.app" && -f "$MAIN_ROOT/app/node_modules/electron/path.txt" ]] &&
   cmp -s "$MAIN_ROOT/app/package-lock.json" "$APP_DIR/package-lock.json"; then
  echo "Cloning app/node_modules from main checkout ($MAIN_ROOT)..."
  if cp -cR "$MAIN_ROOT/app/node_modules" "$APP_DIR/node_modules" 2>/dev/null &&
     [[ -d "$ELECTRON_APP" && -f "$ELECTRON_PATH_TXT" ]]; then
    echo "Worktree deps ready via APFS clone: $ELECTRON_APP"
    exit 0
  fi
  rm -rf "$APP_DIR/node_modules"
fi

# Fast Path B: install JS deps cleanly without downloading Electron, then clone matching Electron.app.
if [[ -n "$MAIN_ROOT" && -d "$MAIN_ROOT/app/node_modules/electron/dist/Electron.app" && -f "$MAIN_ROOT/app/node_modules/electron/path.txt" ]]; then
  if [[ ! -d "$APP_DIR/node_modules" ]]; then
    echo "Installing app JS dependencies in worktree..."
    ELECTRON_SKIP_BINARY_DOWNLOAD=1 npm --prefix "$APP_DIR" ci
  fi

  if [[ -f "$APP_DIR/node_modules/electron/package.json" && -f "$MAIN_ROOT/app/node_modules/electron/package.json" ]]; then
    WT_VER="$(node -e "console.log(JSON.parse(require('fs').readFileSync(process.argv[1],'utf8')).version)" "$APP_DIR/node_modules/electron/package.json")"
    MAIN_VER="$(node -e "console.log(JSON.parse(require('fs').readFileSync(process.argv[1],'utf8')).version)" "$MAIN_ROOT/app/node_modules/electron/package.json")"
    if [[ -n "$WT_VER" && "$WT_VER" == "$MAIN_VER" ]]; then
      echo "Copying Electron $WT_VER binary from main checkout ($MAIN_ROOT)..."
      rm -rf "$APP_DIR/node_modules/electron/dist"
      cp -cR "$MAIN_ROOT/app/node_modules/electron/dist" "$APP_DIR/node_modules/electron/dist" 2>/dev/null || {
        rm -rf "$APP_DIR/node_modules/electron/dist"
        cp -R "$MAIN_ROOT/app/node_modules/electron/dist" "$APP_DIR/node_modules/electron/dist"
      }
      cp "$MAIN_ROOT/app/node_modules/electron/path.txt" "$ELECTRON_PATH_TXT"
      if [[ -d "$ELECTRON_APP" && -f "$ELECTRON_PATH_TXT" ]]; then
        echo "Worktree Electron binary ready: $ELECTRON_APP"
        exit 0
      fi
    fi
  fi
fi

# Fallback: full clean install including Electron download.
echo "Running full npm ci in $APP_DIR..."
env -u ELECTRON_SKIP_BINARY_DOWNLOAD npm --prefix "$APP_DIR" ci

if [[ ! -d "$ELECTRON_APP" || ! -f "$ELECTRON_PATH_TXT" ]]; then
  echo "ERROR: Electron.app is still missing at $ELECTRON_APP" >&2
  exit 1
fi
echo "Worktree deps ready via npm ci: $ELECTRON_APP"
