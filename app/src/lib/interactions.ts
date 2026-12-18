import type { InteractionDurability, SessionEvent } from "../protocol";

export type InteractionState = "opened" | "resolved";

export type InteractionMeta = {
  id: string;
  durability?: InteractionDurability;
  state: InteractionState;
  outcome?: string;
};

export type InteractionStatus = {
  state: InteractionState;
  outcome?: string;
};

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

export function readInteraction(value: unknown): InteractionMeta | undefined {
  const data = asRecord(value);
  const raw = asRecord(data?.interaction);
  if (!raw) return undefined;
  const id = typeof raw.id === "string" ? raw.id.trim() : "";
  if (!id) return undefined;
  if (raw.state !== "opened" && raw.state !== "resolved") return undefined;
  const durability = raw.durability === "ephemeral_rpc" || raw.durability === "durable"
    ? raw.durability : undefined;
  const outcome = typeof raw.outcome === "string" && raw.outcome.trim() ? raw.outcome : undefined;
  return { id, durability, state: raw.state, ...(outcome ? { outcome } : {}) };
}

export function interactionStatusInEvents(
  events: readonly SessionEvent[] | undefined,
  sessionId: string | undefined,
  id: string,
  kind?: "approval" | "question",
): InteractionStatus | undefined {
  if (!events?.length || !id) return undefined;
  let status: InteractionStatus | undefined;
  for (const event of events) {
    if (sessionId && event.sessionId !== sessionId) continue;
    if (kind && !event.kind.startsWith(kind + "_")) continue;
    const data = asRecord(event.data);
    const interaction = readInteraction(event.data);
    if (interaction?.id === id) {
      status = { state: interaction.state, ...(interaction.outcome ? { outcome: interaction.outcome } : {}) };
    }
    if (event.kind === "approval_requested" && data?.id === id) {
      status = { state: "opened" };
    } else if (event.kind === "approval_resolved" && data?.approvalId === id) {
      status = status?.state === "resolved" && status.outcome
        ? status
        : {
            state: "resolved",
            ...(typeof data?.decision === "string" && data.decision ? { outcome: data.decision } : {}),
          };
    } else if (event.kind === "question_requested" && data?.requestId === id) {
      status = { state: "opened" };
    } else if (event.kind === "question_resolved" && data?.requestId === id) {
      status = status?.state === "resolved" && status.outcome
        ? status
        : {
            state: "resolved",
            ...(typeof data?.outcome === "string" && data.outcome ? { outcome: data.outcome } : {}),
          };
    }
  }
  return status;
}

export function isInteractionResolved(
  events: readonly SessionEvent[] | undefined,
  sessionId: string | undefined,
  id: string,
  kind?: "approval" | "question",
): boolean {
  return interactionStatusInEvents(events, sessionId, id, kind)?.state === "resolved";
}

export function isInteractionExpired(
  events: readonly SessionEvent[] | undefined,
  sessionId: string | undefined,
  id: string,
): boolean {
  const status = interactionStatusInEvents(events, sessionId, id);
  return status?.state === "resolved" && status.outcome === "expired";
}
