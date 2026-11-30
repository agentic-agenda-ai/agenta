# M0 runtime capability matrix

- Date: 2026-11-30
- Host: macOS arm64
- Codex: `codex-cli 0.172.0`, logged in with ChatGPT
- DSH: `0.2.2-rc.1`, installed and logged in
- Antigravity: app found, `language_server` binary found
- Fake: built into agentad

This is the current **implementation** state, not a claim that M0 is complete.
M0 still needs the DSH and Antigravity ACP adapters and the `lark-cli` path.

## Matrix

| Capability | Codex (app-server) | DSH (ACP) | Antigravity (ACP) | Fake |
|---|---|---|---|---|
| Transport | JSON-RPC over stdio | ACP over stdio (planned) | ACP over stdio (planned) | In-process script |
| Detected | yes | yes | yes | yes |
| Logged in | yes | yes | no | n/a |
| Adapter ready | **yes** | **no** | **no** | **yes** |
| Models listed | 10 | 1 | 1 | 2 |
| Streaming text | yes | not wired | not wired | yes |
| Plan events | yes | not wired | not wired | yes |
| Command approval | yes | not wired | not wired | yes |
| File-change approval | yes | not wired | not wired | yes |
| Interrupt | yes | not wired | not wired | yes |
| Resume thread | protocol supports; app not wired | unknown | unknown | n/a |
| File change events | yes (`fileChange`) | unknown | unknown | yes |
| MCP tool events | yes | unknown | unknown | no |
| Worktree execution | yes | n/a | n/a | yes (scratch) |

## Codex notes

Validated end-to-end on 2026-11-30:

1. `initialize` with `capabilities.experimentalApi=true`.
2. `thread/start` with `cwd`, `model`, `approvalPolicy=on-request`,
   `approvalsReviewer=user`, `sandbox=workspace-write`, `ephemeral=false`.
3. `turn/start` with text input and `effort`.
4. `item/agentMessage/delta` → streaming assistant text.
5. `item/commandExecution/requestApproval` → approval card; accepting with
   `{"decision":"accept"}` resumes the turn.
6. `item/completed` for `commandExecution` → `tool_completed` with output.
7. `turn/completed` → session `waiting_input`.
8. `turn/interrupt` is implemented but not exercised in the M1 demo.

Observed environment quirk: in the sandboxed development shell, Codex's own
sandbox failed to start, so the command approval was surfaced. On a normal Mac
this may not trigger; the approval path is still valid and tested.

## DSH notes

- `dsh acp` is the intended transport.
- Current detection only reports the binary, version, login state, and a model.
- `adapter_ready=false` so the UI disables it in onboarding and settings.
- Next step: implement the ACP client (initialize, session/new, prompt,
  request_permission, cancel) and map its events to `SessionEvent`.

## Antigravity notes

- The app binary exists, but no ACP entry point was confirmed.
- `logged_in=false`, `adapter_ready=false`.
- Next step: locate/confirm the ACP entry and auth flow before writing the
  adapter. Do not fake capability in the UI.

## Fake notes

The fake runtime is intentionally scripted, not an LLM. It emits:

- greeting / plan
- `bash git status --short`
- two `file_change` items
- an approval request (`fake-approval-1`)
- after approval: deploy tool output and a summary
- streamed replies for follow-up messages

It is the default demo path and the basis for `scripts/smoke.sh`.
