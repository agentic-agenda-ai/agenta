# ADR 0003: Separate control plane and execution node; one worktree per session

- Status: Accepted
- Date: 2026-11-30

## Context

Agenta is a Todo manager and an agent orchestrator. The machine that displays
the agenda is not necessarily the machine that runs long coding tasks. Even in
the single-Mac MVP, mixing UI state with agent processes makes restart,
concurrency, and future remote execution harder.

## Decision

- `agentad` is the **control plane**: it owns entities, sessions, event logs,
  routing, and SQLite.
- Runtime processes are **execution**: Codex app-server / ACP / fake run as
  child processes, one runtime context per session.
- Every session gets a working directory:
  - If the Todo has a git workspace, create a git worktree under
    `<AGENTA_HOME>/worktrees/<repo>/<slug>-<short-session-id>` on branch
    `agenta/<slug>-<short-session-id>`.
  - Otherwise use a scratch directory under `<AGENTA_HOME>/worktrees/scratch`.
- Each Agent gets an isolated runtime config directory under
  `<AGENTA_HOME>/runtimes/codex/<agent-id>`; login/config files are symlinked
  from the source `CODEX_HOME` instead of copied.
- Session events are appended to SQLite and broadcast over WebSocket. The UI
  can replay history with `session.events?after_seq=N`.

## Consequences

Positive:

- Restarting the UI does not kill agents.
- The daemon can later move to a Mac mini or GPU devbox without changing the
  renderer contract.
- Worktrees isolate concurrent Todos and make cleanup/merge tractable.
- Event replay gives us a durable audit trail and a path to resume.

Negative:

- Worktree lifecycle (create / cleanup / merge / PR) becomes product surface.
- Symlinked credentials can break if the source config moves.
- The daemon must supervise child processes and handle crashes.

## Not decided yet

- How to reattach a Codex / ACP thread after daemon restart.
- How to finish a worktree is resolved by ADR 0004: local merge when there is
  no GitHub remote, push + PR when `gh` is available, otherwise a compare URL.
