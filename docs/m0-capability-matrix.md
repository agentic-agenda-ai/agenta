# M0 runtime capability matrix

- Date: 2026-12-01
- Host: macOS arm64
- Codex: `codex-cli 0.172.0`, logged in with ChatGPT
- DSH: `0.2.2-rc.1`, installed and logged in; ACP verified end-to-end
- Antigravity: app found, `language_server` binary found; no ACP endpoint
- Fake: built into agentad

This is the current **implementation** state, not a claim that M0 is complete.
M0 now has a working DSH ACP adapter. Antigravity is wired to an optional ACP
bridge, but the shipped app does not expose one.

## Matrix

| Capability | Codex (app-server) | DSH (ACP) | Antigravity (ACP bridge) | Fake |
|---|---|---|---|---|
| Transport | JSON-RPC over stdio | ACP over stdio | ACP over stdio via external bridge | In-process script |
| Detected | yes | yes | yes (app only) | yes |
| Logged in | yes | yes | no | n/a |
| Adapter ready | **yes** | **yes** | **no** | **yes** |
| Models listed | 2 | 1 (from `session/new`) | 1 fallback | 2 |
| Streaming text | yes | yes | not verified | yes |
| Plan events | yes | no (DSH does not emit a plan) | not verified | yes |
| Command approval | yes | yes | not verified | yes |
| File-change approval | yes | yes | not verified | yes |
| Interrupt | yes | yes (`session/cancel`) | not verified | yes |
| Resume thread | `thread/resume` with `excludeTurns:true`; verified across processes | `session/resume`; wired and verified across processes | unknown | n/a |
| File change events | yes (`fileChange`) | yes (`diff` tool content) | not verified | yes |
| Tool events | yes | yes (`tool_call` / `tool_call_update`) | not verified | yes |
| MCP tool events | yes | yes (ACP `mcpCapabilities.http`) | not verified | no |
| Worktree execution | yes | yes | n/a | yes (scratch) |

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

Validated end-to-end on 2026-12-01 through `agentad`:

1. `initialize` with `protocolVersion=1`, no client fs/terminal capabilities.
2. `session/new` with the session worktree as `cwd`; DSH returns `sessionId`
   and `configOptions` for model + reasoning effort.
3. `session/set_config_option` selects the agent's model and effort. The
   adapter matches model ids by normalized substring, so
   `deepseek-v4.1-flash` matches DSH's longer provider-qualified value.
4. `session/prompt` streams `agent_message_chunk`, `agent_thought_chunk`,
   `tool_call`, `tool_call_update`, `plan`, and `usage_update`.
5. `session/request_permission` becomes an approval card. Accepting sends
   `{"outcome":{"outcome":"selected","optionId":"allow-once"}}`.
6. `session/cancel` requests an interrupt; the prompt resolves with
   `stopReason="cancelled"` and the session becomes `interrupted`.
7. `session/close` is sent on stop.

DSH writes a composed `cordis.yml` into `$DSH_HOME/profiles/acp` on boot. To
avoid mutating `~/.dsh`, the adapter prepares an Agenta-owned DSH home under
`<AGENTA_HOME>/runtimes/dsh-home`, copies the profile package files, and
symlinks `.credentials.yaml` / `.anonymous-user-id` / `settings.yaml`.

Observed environment quirk: DSH's own `workspace-write` sandbox backend is not
usable in this development shell, so it asks to escalate to `danger-full-access`
and every command surfaces an approval. The approval path works; on a normal
Mac the sandbox may be available and fewer approvals will appear.

## Antigravity notes

- The shipped `language_server` is a Go LSP/agent server, not an ACP endpoint.
  No ACP entry was found in the app bundle.
- Agenta probes the native `antigravity acp` from T3 Code or a local
  installation. It also accepts `AGENTA_ANTIGRAVITY_ACP_CMD` or a standalone
  ACP bridge and reports the bridge's advertised capabilities.

## ACP skill grants

Agenta recomputes the union of Agent, group, and membership grants when
starting or restoring a session. Native DSH and Antigravity use these grants
for personal skill discovery. Both retain repository and built-in skill
discovery and the tool's inherited `HOME`. Custom Antigravity ACP bridges
manage their own skill discovery.

- DSH keeps its per-Agent `DSH_HOME` and applies a session-specific
  `skill-filesystem` patch. The provider reads one materialized skill root and
  one empty root, with no custom search directories. Explicit grants resolve
  from the configured DSH homes, `~/.agents`, and the source Codex home.
- Native Antigravity uses a per-session `--gemini-dir` and the default
  `antigravity-cli` app-data directory. Agenta copies the granted skills and
  their resources into `config/skills`, retains settings, MCP configuration,
  and rules, and leaves shared skill and plugin manifests out. The standard
  Gemini skill directories, `~/.agents`, and the source Codex home supply
  explicit grants. Old Agenta native sessions reuse the legacy conversations
  and brain data. The session keeps its own app-data skill directory.

Verified on 2026-12-01 with DSH 0.2.2-rc.1 and native Antigravity ACP 1.5.18.
Four candidate `agentad` sessions exercised one Agent in two concurrent groups
per runtime. DSH's installed filesystem provider and Antigravity's
`available_commands_update` each showed the Agent's grant, the active group's
grant, and the repository skill. The other group and unauthorized personal
skills were absent. A separate probe reopened a DSH native ID with the same
`DSH_HOME` and reopened a legacy Antigravity native ID with the filtered
Gemini directory and its original login. Antigravity advertised the current
grant and the repository skill on restore.

## Fake notes

The fake runtime is intentionally scripted, not an LLM. It emits:

- greeting / plan
- `bash git status --short`
- two `file_change` items
- an approval request (`fake-approval-1`)
- after approval: deploy tool output and a summary
- streamed replies for follow-up messages

It is the default demo path and the basis for `scripts/smoke.sh`.
