# AGENTS.md

Guidance for coding agents working in this repository.

## What this is

Agenta is a Mac desktop **Agentic Agenda**: Todo management plus multi-agent
orchestration. The UI is Electron + React; the core is the Rust daemon
`agentad`. The design source of truth is
[`docs/design/agenta_design_v3.md`](docs/design/agenta_design_v3.md).

Read the design doc before changing product behavior. The short version:

- Triage first, then group. A single agent is a solo group.
- Inbox is for inputs you have not decided on. "帮我做 X" becomes a Todo routed
  to a group; "记一下 X" becomes an unscheduled, unassigned Todo.
- Skills are a union; permissions are an intersection. A group can only tighten.
- The watchdog is deterministic engine code, not a monitor agent.
- Control plane (`agentad`) and execution (runtime processes / worktrees) are
  separate from day one.

## Repository map

| Path | Responsibility |
|---|---|
| `crates/agenta-protocol` | Wire types, RPC params, `ts-rs` bindings |
| `crates/agenta-core` | SQLite store, service functions, triage, seed data |
| `crates/agenta-runtime` | Codex app-server client, fake runtime, detection, manager |
| `crates/agenta-node` | Worktree manager, per-agent `CODEX_HOME` |
| `crates/agenta-orch` | Router and watchdog seams |
| `crates/agentad` | axum HTTP + WebSocket daemon, RPC dispatch |
| `app/electron` | Electron main/preload, spawns agentad, capture window |
| `app/src` | React UI |
| `app/src/protocol` | Generated TS bindings (copied from Rust) |
| `scripts/smoke.sh` | Fake-runtime end-to-end smoke |

## Build and test

### Remote builds for configured checkouts

Before building, check `git config --local --get agenta.devboxBuild`. When set,
these instructions take precedence over the local commands below for both
lead and delegated sessions. Include this rule in each delegation.

- From the worktree under test, run `"$(git config --local --get agenta.devboxBuild)" test`.
  Use `build` for Rust binaries, `test` for Rust tests and smoke, `web` for the
  frontend build and unit tests, or `all` for both suites.
- Do not run Cargo locally, including through scripts, unless the user
  explicitly re-enables it. If remote execution is blocked, report the blocker.
- The launcher builds committed sources at the calling worktree's HEAD.
  Check for uncommitted and untracked changes before claiming coverage.
  Coordinate with the lead for uncommitted work. Avoid duplicate builds.
- Linux binaries cannot be bundled into the Mac app. Keep Electron UI checks
  and macOS packaging on macOS, using existing compatible binaries while
  local Cargo is paused.

### Local commands for other checkouts

```bash
cargo check --workspace
cargo test --workspace
cargo build -p agentad

cd app
npm install
npm run build          # tsc --noEmit + vite build
npm run dev            # Vite + Electron
```

If the environment blocks the default Cargo cache, set `CARGO_HOME` to a
writable directory. If Electron is launched with `ELECTRON_RUN_AS_NODE=1`
inherited, unset it first (`env -u ELECTRON_RUN_AS_NODE ...`).

### Git worktrees and Electron E2E

- Fresh git worktrees do not contain gitignored `app/node_modules/`.
  Do **not** run `ELECTRON_SKIP_BINARY_DOWNLOAD=1 npm --prefix app ci` when verifying UI or desktop changes, or desktop E2E tests (`app/tests/*.electron.cjs`) will be skipped.
- Run `./scripts/ensure-worktree-deps.sh` in a worktree: when the main checkout already has matching dependencies and `Electron.app`, it clones them quickly via APFS copy-on-write and falls back to full `npm ci` otherwise.
- Run real Electron E2E tests with `env -u ELECTRON_RUN_AS_NODE ./app/node_modules/.bin/electron app/tests/<suite>.electron.cjs`.
- Run `./scripts/setup-local-signing.sh` once to install a local `"Agenta Local Dev"` code-signing certificate; `build-mac-app.sh` and `install-local-app.sh` automatically pick it up so macOS TCC preserves `Documents` / `Desktop` folder grants across rebuilds instead of re-prompting on every ad-hoc `cdhash`.
- Rebuild and reinstall the local Mac desktop app with `./scripts/install-local-app.sh --release`.

## Protocol changes

1. Edit `crates/agenta-protocol/src/lib.rs` (or the relevant submodule under `crates/agenta-protocol/src/`).
2. Run `./scripts/check-protocol.sh --sync` to regenerate `crates/agenta-protocol/bindings` and sync `app/src/protocol/`.
3. Update `app/src/protocol/index.ts` for new top-level types, and verify with `./scripts/check-protocol.sh`.
4. Update the RPC dispatcher in `crates/agentad/src/rpc.rs`.
5. Run `cargo check --workspace` and `cd app && npx tsc --noEmit`.

Do not hand-write a second copy of a protocol type in the UI.

## Daemon auth

`agentad` binds `127.0.0.1` and rotates `<AGENTA_HOME>/auth.token` on every
start (mode `0600`). `/rpc` requires `Authorization: Bearer <token>`; `/ws`
accepts the same header or `?token=`. Browser Origins are limited to
`file://`, `null`, and Vite `http://127.0.0.1:5173` / `:4173`; native CLI
callers send no Origin. Electron reads the token through the `agenta:token`
IPC bridge, so restarting the daemon does not require restarting the window.

## Runtime rules

- `fake` is the default for UI work and tests. Do not burn Codex tokens for
  layout changes.
- Codex uses `codex app-server` over stdio. Keep `CODEX_HOME` isolated per
  Agent; only symlink credentials/config from the source home.
- DSH and Antigravity speak ACP. Each Agent gets an isolated runtime home
  (`runtimes/dsh/<agent_id>`, `runtimes/antigravity/<agent_id>`) with only
  credentials/config linked in. Antigravity prefers T3 Code's
  `~/.t3/tools/antigravity-acp/.../antigravity acp` and reuses `~/.gemini`
  login state; `AGENTA_ANTIGRAVITY_ACP_CMD` overrides the launch command.
- Every session must have a cwd. Git workspaces get a worktree; otherwise use a
  scratch directory.
- Persist every `SessionEvent` before broadcasting it. The event log is the
  audit trail and the replay source.

## UI conventions

- Light and dark themes share the CSS variables in `app/src/styles.css`
  (`--bg`, `--panel`, `--border`, `--text`, `--muted`, `--accent`, etc.).
- Layout: 218px sidebar / 372px list / flexible detail / 350px inspector.
  The inspector hides below 1280px; the sidebar narrows below 1020px.
- Font stack: `-apple-system, BlinkMacSystemFont, "PingFang SC", ...`.
- Keep the three-column information density. Prefer compact rows and clear
  status chips over large cards.
- The quick capture window is a separate Electron window (`?capture=1`), not
  just a modal. The modal is the browser fallback.
- `window.agenta` is the preload bridge. It may be absent in browser-only dev;
  always guard it.

## Testing expectations

- Rust: add unit tests for service/store logic. `cargo test --workspace` must
  pass.
- TypeScript: `npx tsc --noEmit` and `npm run build` must pass.
- End-to-end: `./scripts/smoke.sh` must pass for the fake runtime.
- For real Codex changes, verify a worktree session, an approval, and a
  `turn_completed` event before claiming M1 behavior.
- Do not commit `.data/`, `.probe/`, `target/`, `node_modules/`, or logs.

## Current known gaps

- Session reattach after daemon restart (active sessions are marked
  interrupted, not reattached).
- GitHub PR creation depends on a logged-in `gh`; the local merge path is
  covered by tests, the PR path is not.
- Menu bar count / notifications.
- Component tests and a committed Playwright suite.

## Style

- Keep changes surgical. This is a walking skeleton; prefer a small vertical
  slice over a broad refactor.
- Comments should explain *why*, not restate the code.
- Do not add a dependency unless it removes a real amount of code or risk.
- No secrets in the repo. Runtime credentials live outside the repo and are
  symlinked by `agenta-node`.
