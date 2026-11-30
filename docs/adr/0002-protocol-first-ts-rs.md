# ADR 0002: Protocol-first with generated TypeScript bindings

- Status: Accepted
- Date: 2026-11-30

## Context

The UI and daemon are written in different languages and evolve together. A
hand-written TypeScript mirror of Rust structs drifts quickly, especially while
the Todo/session/agent model is still changing. We also want a fake runtime so
UI work does not depend on model latency or token spend.

## Decision

1. `crates/agenta-protocol` is the single source of truth for wire types.
2. Every protocol type derives `ts_rs::TS`; `cargo test -p agenta-protocol`
   exports bindings to `crates/agenta-protocol/bindings`.
3. The bindings are copied to `app/src/protocol` and imported by the renderer.
4. RPC methods are string-dispatched in `crates/agentad/src/rpc.rs`; params
   structs live in the protocol crate.
5. `fake` is a first-class runtime with scripted streaming, plan, tool, and
   approval events. It is the default demo path and the base for UI tests.

## Consequences

Positive:

- One contract; compile errors in Rust and TypeScript surface drift early.
- The fake runtime makes the full UI demoable offline.
- New RPC methods follow a predictable shape.

Negative:

- `ts-rs` export requires running a Rust test after protocol changes.
- The generated files are checked in, so protocol changes produce larger diffs.
- The RPC dispatcher is manually maintained; there is no generated client yet.

## Workflow

```bash
# After changing protocol types:
cargo test -p agenta-protocol
cp crates/agenta-protocol/bindings/*.ts app/src/protocol/
```

The `app/src/protocol/index.ts` barrel is maintained by hand.
