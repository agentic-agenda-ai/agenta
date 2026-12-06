#!/bin/zsh
# Regenerate every brand asset: SVGs, Brand.tsx, PNGs and AppIcon.icns.
# Needs app/node_modules (npm --prefix app ci) for Electron, and macOS iconutil.
set -euo pipefail
cd "${0:A:h}/../.."

python3 scripts/brand/generate.py
env -u ELECTRON_RUN_AS_NODE app/node_modules/.bin/electron scripts/brand/render.cjs scripts/brand/.render-jobs.json
iconutil -c icns app/assets/brand/AppIcon.iconset -o app/assets/brand/AppIcon.icns
rm -rf app/assets/brand/AppIcon.iconset scripts/brand/.render-jobs.json
echo "brand assets updated in app/assets/brand"
