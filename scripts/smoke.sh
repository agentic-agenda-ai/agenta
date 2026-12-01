#!/usr/bin/env bash
# End-to-end smoke test against the fake runtime.
#
# It starts an isolated agentad, completes onboarding, creates a Todo,
# starts a fake session, approves the scripted approval, and checks that
# the session reaches waiting_input with a tool result and final message.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BIN="${AGENTA_AGENTAD_BIN:-$ROOT/target/debug/agentad}"
PORT="${AGENTA_SMOKE_PORT:-4739}"
HOME_DIR="$(mktemp -d "${TMPDIR:-/tmp}/agenta-smoke.XXXXXX")"
LOG="$HOME_DIR/agentad.log"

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
  rm -rf "$HOME_DIR"
}
trap cleanup EXIT

AGENTA_HOME="$HOME_DIR" AGENTA_PORT="$PORT" "$BIN" >"$LOG" 2>&1 &
DAEMON_PID=$!

rpc() {
  local id="$1"
  local method="$2"
  local params="${3:-}"
  if [[ -z "$params" ]]; then params='{}'; fi
  curl -sS -X POST "http://127.0.0.1:$PORT/rpc" \
    -H "authorization: Bearer $TOKEN" \
    -H 'content-type: application/json' \
    -d "{\"jsonrpc\":\"2.0\",\"id\":$id,\"method\":\"$method\",\"params\":$params}"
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

BOOTSTRAP="$(rpc 1 app.completeOnboarding '{"runtime":"fake","model":"fake-smart","effort":"medium","workingDir":null,"agentName":"Smoke"}')"
AGENT_ID="$(jq -r '.result.agents[0].id' <<<"$BOOTSTRAP")"
GROUP_ID="$(jq -r '.result.groups[0].id' <<<"$BOOTSTRAP")"
if [[ "$AGENT_ID" == "null" || "$GROUP_ID" == "null" ]]; then
  echo "onboarding failed: $BOOTSTRAP" >&2
  exit 1
fi

TODO="$(rpc 2 todo.create "{\"title\":\"Smoke: fake runtime\",\"description\":\"verify the event stream\",\"doneWhen\":\"approval works\",\"status\":\"ready\",\"priority\":\"medium\",\"quadrant\":\"not_urgent_important\",\"groupId\":\"$GROUP_ID\",\"assigneeAgentId\":\"$AGENT_ID\"}")"
TODO_ID="$(jq -r '.result.id' <<<"$TODO")"
if [[ "$TODO_ID" == "null" ]]; then
  echo "todo.create failed: $TODO" >&2
  exit 1
fi

SESSION="$(rpc 3 session.create "{\"todoId\":\"$TODO_ID\",\"agentId\":\"$AGENT_ID\",\"groupId\":\"$GROUP_ID\"}")"
SESSION_ID="$(jq -r '.result.id' <<<"$SESSION")"
if [[ "$SESSION_ID" == "null" ]]; then
  echo "session.create failed: $SESSION" >&2
  exit 1
fi

APPROVAL_ID=""
for _ in $(seq 1 100); do
  EVENTS="$(rpc 4 session.events "{\"sessionId\":\"$SESSION_ID\",\"after_seq\":0}")"
  APPROVAL_ID="$(jq -r '[.result.events[] | select(.kind == "approval_requested")][0].data.id // empty' <<<"$EVENTS")"
  if [[ -n "$APPROVAL_ID" ]]; then
    break
  fi
  sleep 0.1
done

if [[ -z "$APPROVAL_ID" ]]; then
  echo "no approval_requested event; events:" >&2
  jq '.result.events[] | {seq, kind, text}' <<<"$EVENTS" >&2 || true
  exit 1
fi

rpc 5 session.approve "{\"sessionId\":\"$SESSION_ID\",\"approvalId\":\"$APPROVAL_ID\",\"decision\":\"accept\"}" >/dev/null

STATUS=""
for _ in $(seq 1 150); do
  EVENTS="$(rpc 6 session.events "{\"sessionId\":\"$SESSION_ID\",\"after_seq\":0}")"
  STATUS="$(jq -r '.result.session.status' <<<"$EVENTS")"
  if [[ "$STATUS" == "waiting_input" || "$STATUS" == "failed" ]]; then
    break
  fi
  sleep 0.1
done

if [[ "$STATUS" != "waiting_input" ]]; then
  echo "session did not settle: $STATUS" >&2
  jq '.result.events[] | {seq, kind, text, status}' <<<"$EVENTS" >&2 || true
  exit 1
fi

for KIND in approval_requested approval_resolved tool_completed assistant_message turn_completed; do
  if ! jq -e --arg kind "$KIND" '[.result.events[] | select(.kind == $kind)] | length > 0' <<<"$EVENTS" >/dev/null; then
    echo "missing event kind: $KIND" >&2
    jq '.result.events[] | {seq, kind, text}' <<<"$EVENTS" >&2 || true
    exit 1
  fi
done

echo "PASS: onboarding -> todo -> fake session -> approval -> waiting_input"
echo "  todo:    $TODO_ID"
echo "  session: $SESSION_ID"
echo "  events:  $(jq '.result.events | length' <<<"$EVENTS")"
