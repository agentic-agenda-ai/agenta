import type { QuestionDelivery, SessionEvent } from "../protocol";

export type QuestionOption = {
  label: string;
  description: string;
};

export type QuestionItem = {
  id: string;
  prompt: string;
  header: string;
  options: QuestionOption[];
  allowCustom: boolean;
  multiSelect: boolean;
  secret: boolean;
};

export type QuestionRequest = {
  requestId: string;
  questions: QuestionItem[];
};

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

export function readQuestionRequest(data: unknown): QuestionRequest | undefined {
  const record = asRecord(data);
  if (!record || typeof record.requestId !== "string" || !Array.isArray(record.questions)) return;
  const questions = record.questions.flatMap((question: unknown): QuestionItem[] => {
    const item = asRecord(question);
    if (!item || typeof item.id !== "string" || typeof item.question !== "string") return [];
    const options = Array.isArray(item.options)
      ? item.options.flatMap((option: unknown): QuestionOption[] => {
          const entry = asRecord(option);
          if (!entry || typeof entry.label !== "string") return [];
          return [{
            label: entry.label,
            description: typeof entry.description === "string" ? entry.description : "",
          }];
        })
      : [];
    return [{
      id: item.id,
      prompt: item.question,
      header: typeof item.header === "string" ? item.header : "",
      options,
      allowCustom: item.allowCustom === true,
      multiSelect: item.multiSelect === true,
      secret: item.secret === true,
    }];
  });
  if (questions.length === 0 || questions.length !== record.questions.length) return;
  return { requestId: record.requestId, questions };
}

export function readQuestionRequestId(data: unknown): string | undefined {
  const record = asRecord(data);
  if (!record) return;
  if (typeof record.requestId === "string" && record.requestId.trim()) return record.requestId;
  const interaction = asRecord(record.interaction);
  return typeof interaction?.id === "string" && interaction.id.trim() ? interaction.id : undefined;
}

export function readQuestionInteractionId(data: unknown): string | undefined {
  const interaction = asRecord(asRecord(data)?.interaction);
  return typeof interaction?.id === "string" && interaction.id.trim() ? interaction.id.trim() : undefined;
}

export function readQuestionDurable(data: unknown): boolean {
  const interaction = asRecord(asRecord(data)?.interaction);
  if (interaction?.durability === "durable") return true;
  if (interaction?.durability === "ephemeral_rpc") return false;
  const delivery = readQuestionDelivery(data);
  return delivery === "steer_or_message" || delivery === "prompt";
}

// Durable question IDs never become valid again after resolution, while
// ephemeral RPC IDs may legitimately be reused by a later request.
export function durableResolvedQuestionIds(events: readonly SessionEvent[], sessionId?: string): Set<string> {
  const durableRequested = new Set<string>();
  const durableSteerRequested = new Set<string>();
  const resolved = new Set<string>();
  for (const event of events) {
    if (sessionId && event.sessionId !== sessionId) continue;
    const record = asRecord(event.data);
    const requestId = typeof record?.requestId === "string" && record.requestId.trim()
      ? record.requestId.trim() : undefined;
    const interaction = asRecord(record?.interaction);
    const interactionId = readQuestionInteractionId(event.data);
    if (event.kind === "question_requested") {
      if (readQuestionDurable(event.data)) {
        if (requestId) durableRequested.add(requestId);
        if (interactionId) durableRequested.add(interactionId);
        if (readQuestionDelivery(event.data) === "steer_or_message") {
          if (requestId) durableSteerRequested.add(requestId);
          if (interactionId) durableSteerRequested.add(interactionId);
        }
      }
      continue;
    }
    if (event.kind === "user_message") {
      if (carriesQuestionAnswer(event.data)) {
        for (const actionId of readQuestionAnswerActionIds(event.data)) {
          if (durableRequested.has(actionId)) resolved.add(actionId);
        }
      } else if (!record?.queueId
        && record?.delegationFollowup !== true
        && record?.scheduledFollowup !== true
        && record?.autoResume !== true) {
        for (const id of durableSteerRequested) resolved.add(id);
      }
      continue;
    }
    if (event.kind === "question_resolved") {
      const durable = readQuestionDurable(event.data)
        || Boolean(requestId && durableRequested.has(requestId))
        || Boolean(interactionId && durableRequested.has(interactionId));
      if (!durable) continue;
      if (requestId) resolved.add(requestId);
      if (interactionId) resolved.add(interactionId);
      continue;
    }
    if (interaction?.state === "resolved" && interactionId) {
      const durable = readQuestionDurable(event.data)
        || durableRequested.has(interactionId)
        || Boolean(requestId && durableRequested.has(requestId));
      if (durable) resolved.add(interactionId);
    }
  }
  return resolved;
}

// Old ACP clients recorded both the tool prompt and its native form. Keep
// the pair retired after submission, even without a question_resolved event.
export function replacedByNativeForm(event: SessionEvent, next?: SessionEvent): boolean {
  if (next?.kind !== "approval_requested" || next.sessionId !== event.sessionId || next.seq !== event.seq + 1
    || readQuestionDelivery(event.data) !== "prompt" || !readQuestionBlocking(event.data)) return false;
  // Bridges may rename every field. The adjacent native form takes
  // precedence over the ACP text fallback regardless of its labels.
  const approval = asRecord(next.data);
  return readQuestionTextOnly(event.data) && approval?.kind === "elicitation"
    && asRecord(approval.elicitation)?.mode === "form";
}

export function readQuestionDelivery(data: unknown): QuestionDelivery {
  const record = asRecord(data);
  return record?.delivery === "steer_or_message" || record?.delivery === "prompt"
    ? record.delivery
    : "rpc";
}

export function readQuestionBlocking(data: unknown): boolean {
  const record = asRecord(data);
  return record?.blocking !== false;
}

export function readQuestionTextOnly(data: unknown): boolean {
  const record = asRecord(data);
  if (record?.textOnly === true) return true;
  if (record?.textOnly === false) return false;
  return readQuestionDelivery(data) === "prompt";
}

export function readQuestionDismissible(data: unknown): boolean {
  const record = asRecord(data);
  return !readQuestionBlocking(data)
    && readQuestionDelivery(data) === "steer_or_message"
    && record?.allowDismiss !== false;
}

export function readQuestionAnswerActionIds(data: unknown): string[] {
  const record = asRecord(data);
  if (!record) return [];
  const ids: string[] = [];
  const single = asRecord(record.questionAnswer)?.actionId;
  if (typeof single === "string" && single.trim()) ids.push(single.trim());
  if (Array.isArray(record.questionAnswers)) {
    for (const entry of record.questionAnswers) {
      const actionId = asRecord(entry)?.actionId;
      if (typeof actionId === "string" && actionId.trim()) ids.push(actionId.trim());
    }
  }
  return ids;
}

export function readQuestionAnswerText(data: unknown): string | undefined {
  const record = asRecord(data);
  const single = asRecord(record?.questionAnswer)?.answer;
  if (typeof single === "string" && single.trim()) return single.trim();
  if (!Array.isArray(record?.questionAnswers)) return;
  const answers = record.questionAnswers.flatMap((entry) => {
    const answer = asRecord(entry)?.answer;
    return typeof answer === "string" && answer.trim() ? [answer.trim()] : [];
  });
  return answers.length ? answers.join("\n") : undefined;
}

export function carriesQuestionAnswer(data: unknown): boolean {
  const record = asRecord(data);
  if (!record) return false;
  return Boolean(asRecord(record.questionAnswer))
    || (Array.isArray(record.questionAnswers) && record.questionAnswers.length > 0);
}
