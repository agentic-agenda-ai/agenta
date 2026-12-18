# Design snapshot

`agenta_design_v3.md` is a verbatim snapshot of the v3 design doc used to build
this walking skeleton. It still contains absolute links to the original
workspace (mockups and v2/research docs); those links are kept for provenance
and will not resolve inside this repository.

The implementation map:

| Design concept | Code |
|---|---|
| Agent / Group / Membership | `crates/agenta-protocol`, `crates/agenta-core/src/service.rs` |
| Triage / Router | `crates/agenta-orch`, `crates/agenta-core/src/service.rs::triage` |
| Todo / Inbox / Session | `crates/agenta-protocol`, `crates/agentad/src/rpc.rs` |
| Diff / merge | `crates/agenta-node/src/lib.rs`, `app/src/components/TodoDetail.tsx` |
| [Runtime sessions and recovery](runtime-sessions.md) | `crates/agenta-core/src/session_decider.rs`, `crates/agentad/src/session_effects.rs`, `crates/agenta-runtime/src/adapter.rs` |
| Codex app-server | `crates/agenta-runtime/src/codex.rs` |
| Fake runtime | `crates/agenta-runtime/src/fake.rs` |
| Worktree / per-agent config | `crates/agenta-node/src/lib.rs` |
| Three-column UI | `app/src/components/MainWindow.tsx` + `app/src/styles.css` |
| L0 onboarding | `app/src/components/Onboarding.tsx` |
| Quick capture | `app/src/components/QuickCapture.tsx`, `app/electron/main.cjs` |
| WebSocket RPC | `app/src/lib/rpc.ts`, `crates/agentad/src/ws.rs` |
