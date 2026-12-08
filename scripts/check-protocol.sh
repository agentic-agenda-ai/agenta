#!/usr/bin/env bash
# Check or sync ts-rs protocol bindings between crates/agenta-protocol and app/src/protocol.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BINDINGS_DIR="$ROOT/crates/agenta-protocol/bindings"
APP_PROTOCOL_DIR="$ROOT/app/src/protocol"
INDEX_FILE="$APP_PROTOCOL_DIR/index.ts"

MODE="check"
case "${1:-}" in
  "")
    ;;
  --sync)
    MODE="sync"
    ;;
  -h|--help)
    echo "Usage: $0 [--sync]"
    exit 0
    ;;
  *)
    echo "Unknown option: $1" >&2
    echo "Usage: $0 [--sync]" >&2
    exit 2
    ;;
esac

if [[ "$#" -gt 1 ]]; then
  echo "Usage: $0 [--sync]" >&2
  exit 2
fi

TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/agenta-protocol-check.XXXXXX")"
trap 'rm -rf "$TMP_DIR"' EXIT

(
  cd "$ROOT"
  TS_RS_EXPORT_DIR="$TMP_DIR" cargo test --locked -p agenta-protocol --quiet
)

verify_index_exports() {
  local missing_target=0
  local exported_names
  exported_names="$(sed -nE 's/.*from ["'\'']\.\/([^"'\'']+)["'\''].*/\1/p' "$INDEX_FILE")"

  while IFS= read -r name; do
    [[ -z "$name" ]] && continue
    if [[ ! -f "$APP_PROTOCOL_DIR/$name.ts" ]]; then
      echo "ERROR: $INDEX_FILE exports ./$name, but $APP_PROTOCOL_DIR/$name.ts does not exist." >&2
      missing_target=1
    fi
  done <<< "$exported_names"

  if [[ "$missing_target" -ne 0 ]]; then
    exit 1
  fi
}

if [[ "$MODE" == "sync" ]]; then
  mkdir -p "$BINDINGS_DIR" "$APP_PROTOCOL_DIR"
  find "$BINDINGS_DIR" -maxdepth 1 -name '*.ts' -delete
  cp "$TMP_DIR"/*.ts "$BINDINGS_DIR"/

  find "$APP_PROTOCOL_DIR" -maxdepth 1 -name '*.ts' ! -name 'index.ts' -delete
  cp "$TMP_DIR"/*.ts "$APP_PROTOCOL_DIR"/

  for generated in "$TMP_DIR"/*.ts; do
    base="$(basename "$generated" .ts)"
    if ! grep -Fq "\"./$base\"" "$INDEX_FILE" && ! grep -Fq "'./$base'" "$INDEX_FILE"; then
      echo "Note: $base.ts is not directly exported in app/src/protocol/index.ts (if this is a top-level RPC type, add an export there)."
    fi
  done

  verify_index_exports
  echo "Synced protocol bindings into crates/agenta-protocol/bindings and app/src/protocol"
  exit 0
fi

if ! diff -ru "$TMP_DIR" "$BINDINGS_DIR"; then
  echo "ERROR: crates/agenta-protocol/bindings is out of date. Run: ./scripts/check-protocol.sh --sync" >&2
  exit 1
fi

if ! diff -ru --exclude=index.ts "$BINDINGS_DIR" "$APP_PROTOCOL_DIR"; then
  echo "ERROR: app/src/protocol does not match crates/agenta-protocol/bindings. Run: ./scripts/check-protocol.sh --sync" >&2
  exit 1
fi

verify_index_exports
echo "PASS: protocol bindings are in sync"
