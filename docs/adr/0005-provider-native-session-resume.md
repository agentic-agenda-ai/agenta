# ADR 0005: Resume provider-native sessions after an agentad restart

- Status: Accepted
- Date: 2026-12-01

## Context

M2 needs a daemon restart to preserve state without replaying work. Agenta
persists the timeline and Todo state in SQLite, but the provider process
(Codex app-server or an ACP agent) is a child of `agentad` and cannot survive a
restart. Re-sending the original Todo prompt would duplicate file edits and
tool calls.

Both providers already have a native conversation identity and a resume method:

- Codex app-server: `thread/resume` with `threadId` and
  `excludeTurns: true`; an archived thread can be unarchived and retried.
- ACP: `session/resume` with `sessionId`, `cwd`, and `mcpServers`; some agents
  only advertise `loadSession`, which replays history as `session/update`
  notifications.

T3 Code's ACP adapter treats these as capability-gated operations and never
assumes a method exists. Agenta follows the same rule.

## Decision

- Persist the provider conversation id on `Session.native_session_id`
  (serialized as `nativeSessionId`). The old unused `codexThreadId` field is
  replaced; `#[serde(alias = "codexThreadId")]` keeps old databases readable.
- Emit a `status` event whose `data.nativeSessionId` carries the id as soon as
  the provider returns it. The daemon's event consumer writes it to the
  session row before broadcasting, so a crash immediately after startup still
  leaves a resumable id.
- Add `RuntimeContext.resume_session_id` and
  `RuntimeContext.send_initial_prompt`.
  - `session.create` sets `send_initial_prompt: true` and no resume id.
  - `ensure_runtime_started` sets `send_initial_prompt: false` and passes the
    persisted id. A restart therefore never replays the Todo prompt.
- On `agentad` startup, `service::recover_active_sessions` marks
  `starting`, `running`, and `waiting_approval` sessions as `interrupted`,
  clears stale approvals, and appends a notice. `waiting_input` sessions are
  left alone because they have no live turn.
- Codex: try `thread/resume`; on failure emit a notice and fall back to
  `thread/start`. The fallback also does not replay the Todo prompt.
- ACP: read `initialize` capabilities first.
  - `sessionCapabilities.resume` present: use `session/resume`.
  - Otherwise `agentCapabilities.loadSession === true`: use `session/load`
    with updates suppressed, because Agenta already has the timeline.
  - Otherwise: create a new session and say so.
  - Antigravity probes additionally require `loadSession`,
    `sessionCapabilities.resume`, `auth.logout`, and non-empty `authMethods`,
    matching T3 Code's adapter requirements.
- Runtime detection reports `capabilities.resume` when either resume or load is
  advertised, so the UI does not promise a method the agent lacks.

## Consequences

Positive:

- A restart no longer leaves a stale "running" badge or repeats the original
  task.
- The same session can continue after a restart, with provider-side context
  intact.
- Capability gating keeps DSH, Antigravity bridges, and future ACP agents on
  one code path.

Negative:

- A resumed Codex thread may still fail if the provider archived or expired
  it; Agenta falls back to a new thread and tells the user.
- `session/load` replay is dropped, so an agent that only supports load will
  not re-render history from the provider; Agenta's own persisted timeline is
  the source of truth.
- The live Codex resume path is verified on this machine, but it depends on
  the provider keeping the thread; archived threads are retried once.

## Verification

- `cargo test --workspace`
- `service::tests::recovers_only_mid_flight_sessions_and_keeps_native_ids`
- Live DSH: create a session, ask it to remember `42`, restart `agentad`, send
  a follow-up; the reply is `42` and the event log shows
  `已恢复 DeepSeek Harness ACP 会话`.
- Live Codex: same flow with `43`; the reply is `43` and the event log shows
  `已恢复 Codex 会话`.
