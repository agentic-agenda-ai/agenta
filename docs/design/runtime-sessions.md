# Runtime sessions

## Where to make a change

| Concern | Owner |
|---|---|
| Static runtime semantics, wire fields and defaults | `agenta-protocol/src/lib.rs` |
| Installed runtime and negotiated capabilities | `agenta-runtime/src/detect.rs` and provider probes |
| Authorization, execution address, initial message and context | `agentad/src/rpc.rs`, `conversation_provider.rs` and `session_prompt.rs` |
| Session transitions and follow-up eligibility | `agenta-core/src/session_decider.rs` |
| Foreground admission and durable background delivery | `agenta-core/src/session_outbox.rs`, `automation.rs` and `agentad/src/session_effects.rs` |
| Process setup, readiness deadlines and send reservations | `agenta-runtime/src/manager.rs` and `adapter.rs` |
| ACP transport and provider-specific behavior | `agenta-runtime/src/acp/driver.rs`, `dialect.rs` and `dialects/` |
| Turn ownership, diagnostics and interaction lifetime | `agenta-runtime/src/lifecycle.rs` and `ingestion.rs` |
| Projection and storage | `agentad/src/events.rs`, `agenta-core/src/store.rs` and `event_storage.rs` |
| Compatibility with older daemon responses | `app/src/lib/runtimeCapabilities.ts` |

All Rust paths are relative to `crates/`.

## From a user message to a turn

1. The daemon checks access and stages attachments. The decider takes a snapshot, clock and command. It returns a new snapshot and any effects without I/O.
2. Under the session update lock, the store compares the previous status and commits the starting snapshot with a caller-bound intent in `event_queue`. Request deduplication, inherited project assignment and a restart marker participate in that transaction when applicable.
3. The initiating async operation consumes its own lease. The actual message and uploads stay with the caller. The manager reserves a single send and routes it through a registered adapter. Session creation also uses this lease before starting the driver.
4. The worker handles timers, answers and member receipts from the same queue under scheduler leases. It verifies the destination, holds and runtime eligibility again before dispatch. A foreground reservation can never become a background message.
5. Each driver emits through `RuntimeEvents`. The daemon persists events and the session snapshot before broadcasting. The store applies output limits, and turn compaction preserves sequence numbers.

A crash between handing off a send and receiving a receipt leaves delivery uncertain. Recovery uses saved turn evidence. It never treats a leftover foreground intent as permission to resend the original text. This avoids duplicating a tool invocation, at the cost of a manual continuation when there is insufficient evidence.

## Interaction recovery

Process-bound approvals and questions expire when their process exits. A prompt-based ACP question can be answered through a new send. A durable MCP question is stored in `pending_actions`. Answering it commits the action, any replacement Todo hold and the background event together.

For a failed handoff, inspect the origin session's `undeliveredQuestionAnswer` notice and `recentAnsweredQuestions` in the Todo context. Explicit continuation rechecks ownership and loads failed answers from storage. A matching user-message receipt acknowledges compensation. A UI click alone cannot retire the answer.

## Adding a provider

Declare the runtime kind and capabilities in `agenta-protocol`. Register display order, setup guidance and legacy capability defaults in `app/src/lib/runtimeRegistry.ts`. Use `permissionSwitch` for when a change takes effect and `permissionPreset` for provider-specific persisted defaults. A hot switch alone implies no preset.

For ACP, implement `AcpDialect` and add one entry in `acp/dialects/mod.rs`. Discovery and execution use that same registration. Probes take the runtime explicitly. The shared driver applies the dialect's session metadata to catalog, new, load and resume requests. It dispatches provider approval IDs unchanged. Claude Code uses this path with ACP v1, its own auth status and native config choices. A new transport instead implements `RuntimeAdapter` and registers in `RuntimeAdapterRegistry`.

Keep project data out of drivers. Pass prepared context and only the fields needed for execution. Model new behavior as a capability when existing fields do not describe it.

Extend the harness in `crates/agenta-runtime/tests/conformance/`. Run `python3 scripts/check-runtime-boundaries.py` and the configured remote build from a clean checkout of the commit under test. Check the protocol bindings on the build host when changing the wire format. See [repository instructions](../../AGENTS.md) for desktop verification.
