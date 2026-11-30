# ADR 0001: Electron + React + Rust daemon

- Status: Accepted
- Date: 2026-11-30
- Deciders: Agenta v3

## Context

Agenta needs a Mac desktop shell, a dense three-column UI, a long-lived local
orchestrator, and process isolation for multiple coding agents. The design doc
v3 evaluated SwiftUI and Electron. The app is also expected to grow into a
control plane that can drive a remote execution node, so the UI must not own
agent processes or durable state.

## Decision

Use:

- **Electron** for the desktop shell, global shortcuts, window management, and
  packaging.
- **React + TypeScript + Vite** for the renderer.
- **Rust `agentad`** as a separate daemon that owns SQLite, Todo/session state,
  worktrees, and runtime adapters.
- **WebSocket JSON-RPC** between renderer and daemon, plus `POST /rpc` for
  scripts and `GET /health` for readiness.

The renderer is a pure client. It never spawns Codex or writes the database.

## Consequences

Positive:

- The control plane / execution node boundary is real from day one.
- Rust gives us process supervision, SQLite, git worktrees, and future remote
  transport without rewriting the UI.
- React lets us iterate on the information-dense UI quickly.

Negative:

- Two runtimes to build and package (Node/Electron + Rust binary).
- Electron adds memory overhead and a larger app bundle.
- We must keep the protocol and generated TypeScript bindings in sync.

## Alternatives considered

- **SwiftUI only**: best native feel, but locks orchestration into the app
  process and makes a future headless/remote node harder.
- **Tauri**: smaller bundle, but the team's existing Electron/T3 Code workflow
  and UI iteration speed favored Electron for the walking skeleton.
- **Single Node process**: simplest, but gives up Rust's process and SQLite
  ergonomics and the clean daemon boundary.
