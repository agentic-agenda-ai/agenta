# ADR 0004: Source adapters reuse local CLIs and degrade to disabled states

- Status: Accepted
- Date: 2026-12-01

## Context

Design v3 adds two external inputs:

- Lark messages via one Bot per Agent;
- GitHub assigned issues, `agenta`-labelled issues, and review requests.

The first version must work before a GitHub repository or a Lark app review is
ready. It also must not ask the user to paste cloud credentials into Agenta when
they already have `lark-cli` and `gh` logged in on the same Mac.

## Decision

- Add `crates/agenta-source` as a **subprocess host**, not an HTTP client.
  - Lark: one `lark-cli --profile <profile> event consume im.message.receive_v1 --as bot`
    child per bound Agent. NDJSON on stdout; reconnect with a short backoff.
  - GitHub: poll `gh issue list` / `gh pr list` every 120s for each workspace
    whose `origin` is a GitHub remote.
- Both adapters emit the same `SourceEvent` into `agentad`. Ingestion is
  idempotent by `(source, externalId)` across both inbox and Todos.
- Routing:
  - Lark: `BotBinding.routeTo` = `router` (inbox), `self_` (Todo assigned to the
    Bot's Agent), or `group` (Todo assigned to the Agent and the configured
    group).
  - GitHub: an issue/PR with the `agenta` label becomes a Todo assigned to the
    Router Agent; everything else goes to the inbox.
- Missing binary, missing login, or a crashed child is a **status**, not a
  daemon failure. `SourceInfo` is exposed in `Bootstrap.sources` and pushed as
  `ServerEvent::sources`.
- Lark replies are sent only when the inbox item came from Lark, through
  `lark-cli im +messages-reply`. Other sources record the reply action without
  pretending to send.
- GitHub worktree finish is local-first:
  - no GitHub remote: local merge (existing behavior);
  - GitHub remote + `gh`: push branch and `gh pr create` with `Fixes #N` when
    the Todo has a GitHub source;
  - GitHub remote without `gh`: push and return a compare URL (`mode: manual`);
  - push failure: return the compare URL and a readable error, never a
    half-merged repository.

## Consequences

Positive:

- No new credential store; the same login the user already trusts is reused.
- The app is useful with zero cloud setup: fake runtime, local merge, and
  disabled source cards still work.
- Source failures are visible and recoverable without restarting `agentad`.

Negative:

- `lark-cli` and `gh` become optional runtime dependencies with their own
  output formats; parsing must stay defensive.
- Polling GitHub is less immediate than webhooks and is rate-limited by `gh`.
- The sandbox may block `lark-cli`'s event-bus daemon directory; the UI must
  show the reconnect state rather than claiming messages are flowing.

## Not decided yet

- Webhook-based GitHub ingestion and a GitHub App.
- Lark interactive cards / approval callbacks.
- Remote source adapters running on another node.
