#!/usr/bin/env bash
# End-to-end smoke test for the local source adapters.
#
# Uses a fake `lark-cli` that speaks the same subprocess contract as the real
# one (stderr ready marker, NDJSON events on stdout, stdin EOF = shutdown).
# It verifies routing, reply, dedupe-adjacent behavior, and child cleanup
# without touching a real Lark tenant or GitHub repository.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BIN="${AGENTA_AGENTAD_BIN:-$ROOT/target/debug/agentad}"
PORT="${AGENTA_SOURCE_SMOKE_PORT:-4744}"
HOME_DIR="$(mktemp -d "${TMPDIR:-/tmp}/agenta-source-smoke.XXXXXX")"
LOG="$HOME_DIR/agentad.log"
FAKE="$HOME_DIR/fake-lark-cli"
COUNTER="$HOME_DIR/counter"

if [[ ! -x "$BIN" ]]; then
  echo "agentad not found at $BIN" >&2
  echo "run: cargo build -p agentad" >&2
  exit 1
fi

cleanup() {
  if [[ -n "${DAEMON_PID:-}" ]]; then
    kill "$DAEMON_PID" 2>/dev/null || true
    wait "$DAEMON_PID" 2>/dev/null || true
  fi
  pkill -f "$FAKE" 2>/dev/null || true
  rm -rf "$HOME_DIR"
}
trap cleanup EXIT

cat >"$FAKE" <<'FAKE_CLI'
#!/usr/bin/env bash
set -u
if [[ "${1:-}" == "--version" ]]; then
  echo "fake-lark 0.0.1"
  exit 0
fi
if [[ "$*" == *"whoami"* ]]; then
  echo '{"onBehalfOf":{"openId":"ou_fake"}}'
  exit 0
fi
if [[ "$*" == *"+messages-reply"* ]]; then
  echo '{"ok":true,"message_id":"om_reply"}'
  exit 0
fi
if [[ "$*" != *"event consume"* ]]; then
  echo "unexpected args: $*" >&2
  exit 2
fi
echo "[event] consuming as fake" >&2
echo "[event] ready event_key=im.message.receive_v1" >&2
n=$(cat "$FAKE_COUNTER" 2>/dev/null || echo 0)
n=$((n + 1))
echo "$n" >"$FAKE_COUNTER"
printf '%s\n' "{\"type\":\"im.message.receive_v1\",\"message_id\":\"om_fake_$n\",\"chat_id\":\"oc_fake\",\"chat_type\":\"p2p\",\"sender_id\":\"ou_fake\",\"content\":\"来自假 lark-cli 的消息 $n\",\"create_time\":1760000000000}"
# Keep stdout open and wait for the parent to close stdin.
cat >/dev/null
echo "[event] exited reason: signal" >&2
FAKE_CLI
chmod +x "$FAKE"

AGENTA_HOME="$HOME_DIR" \
  AGENTA_PORT="$PORT" \
  AGENTA_LARK_CLI="$FAKE" \
  FAKE_COUNTER="$COUNTER" \
  "$BIN" >"$LOG" 2>&1 &
DAEMON_PID=$!

rpc() {
  local method="$1"
  local params="$2"
  curl -sS -X POST "http://127.0.0.1:$PORT/rpc" \
    -H "authorization: Bearer $TOKEN" \
    -H 'content-type: application/json' \
    -d "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"$method\",\"params\":$params}"
}

for _ in $(seq 1 100); do
  if curl -sf "http://127.0.0.1:$PORT/health" >/dev/null 2>&1; then
    break
  fi
  sleep 0.1
done
if ! curl -sf "http://127.0.0.1:$PORT/health" >/dev/null 2>&1; then
  echo "agentad failed to start; log:" >&2
  cat "$LOG" >&2
  exit 1
fi

TOKEN="$(cat "$HOME_DIR/auth.token")"

BOOTSTRAP="$(rpc app.completeOnboarding '{"runtime":"fake","model":"fake-smart","effort":"medium","workingDir":null,"agentName":"Lark 测试"}')"
AGENT_ID="$(jq -r '.result.agents[0].id' <<<"$BOOTSTRAP")"
if [[ "$AGENT_ID" == "null" ]]; then
  echo "onboarding failed: $BOOTSTRAP" >&2
  exit 1
fi

# Router mode: the first fake message should land in the inbox.
rpc agent.updateBot "{\"agentId\":\"$AGENT_ID\",\"bot\":{\"larkProfile\":\"cli_fake\",\"routeTo\":\"router\",\"groupId\":null}}" >/dev/null
INBOX_COUNT=0
for _ in $(seq 1 50); do
  BOOTSTRAP="$(rpc app.bootstrap 'null')"
  INBOX_COUNT="$(jq -r '.result.inbox | length' <<<"$BOOTSTRAP")"
  [[ "$INBOX_COUNT" -ge 1 ]] && break
  sleep 0.1
done
if [[ "$INBOX_COUNT" -ne 1 ]]; then
  echo "expected one inbox item, got $INBOX_COUNT" >&2
  jq '.result.inbox' <<<"$BOOTSTRAP" >&2
  exit 1
fi
ITEM_ID="$(jq -r '.result.inbox[0].id' <<<"$BOOTSTRAP")"
if [[ "$(jq -r '.result.inbox[0].source.kind' <<<"$BOOTSTRAP")" != "lark" ]]; then
  echo "inbox item is not from Lark" >&2
  exit 1
fi

REPLY="$(rpc inbox.act "{\"id\":\"$ITEM_ID\",\"action\":\"reply\",\"groupId\":null,\"priority\":null,\"quadrant\":null,\"reply\":\"收到\"}")"
if [[ "$(jq -r '.result.status' <<<"$REPLY")" != "replied" ]]; then
  echo "reply failed: $REPLY" >&2
  exit 1
fi

# Self route: the next fake message should become an assigned Todo.
rpc agent.updateBot "{\"agentId\":\"$AGENT_ID\",\"bot\":{\"larkProfile\":\"cli_fake\",\"routeTo\":\"self_\",\"groupId\":null}}" >/dev/null
TODO_ID=""
for _ in $(seq 1 50); do
  BOOTSTRAP="$(rpc app.bootstrap 'null')"
  TODO_ID="$(jq -r --arg agent "$AGENT_ID" '.result.todos[] | select(.assigneeAgentId == $agent) | .id' <<<"$BOOTSTRAP" | head -1)"
  [[ -n "$TODO_ID" ]] && break
  sleep 0.1
done
if [[ -z "$TODO_ID" ]]; then
  echo "expected an assigned Todo" >&2
  jq '.result.todos' <<<"$BOOTSTRAP" >&2
  exit 1
fi
if ! jq -e '.result.sources[] | select(.kind == "lark") | .running == true and .eventCount >= 1' <<<"$BOOTSTRAP" >/dev/null; then
  echo "Lark source is not running" >&2
  jq '.result.sources' <<<"$BOOTSTRAP" >&2
  exit 1
fi

# Unbind: the source disappears and the child exits.
rpc agent.updateBot "{\"agentId\":\"$AGENT_ID\",\"bot\":null}" >/dev/null
sleep 1
if pgrep -f "$FAKE" >/dev/null; then
  echo "fake lark child leaked:" >&2
  pgrep -fl "$FAKE" >&2
  exit 1
fi
BOOTSTRAP="$(rpc app.bootstrap 'null')"
if [[ "$(jq -r '[.result.sources[] | select(.kind == "lark")] | length' <<<"$BOOTSTRAP")" -ne 0 ]]; then
  echo "Lark source still present after unbind" >&2
  jq '.result.sources' <<<"$BOOTSTRAP" >&2
  exit 1
fi

echo "PASS: lark source ingest -> inbox -> reply -> self_ todo -> unbind cleanup"
echo "  todo: $TODO_ID"
