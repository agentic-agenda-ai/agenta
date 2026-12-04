import { useCallback, useMemo } from "react";
import { clockTime } from "../lib/format";
import { t } from "../lib/i18n";
import type { Session, SessionEvent } from "../protocol";
import { useApp } from "../state";
import {
  appendDiffFeedback, ConversationChanges, type ConversationChangeDiff, type ConversationChangeSource,
  type ConversationChangeSources, type DiffFeedback,
} from "./ConversationChanges";
import type { ConversationContextRef } from "../lib/conversation-context";

export function reviewReference(sessionId: string, feedback: DiffFeedback): ConversationContextRef {
  return {
    kind: "review", sessionId,
    path: feedback.path,
    label: `${feedback.path}:${feedback.startLine}${feedback.startLine === feedback.endLine ? "" : `–${feedback.endLine}`}`,
    text: appendDiffFeedback("", feedback),
  };
}

export function SessionChangesPanel({ session, events, taskBase, preferTaskBase, preferReportedBase, onFeedback }: {
  session: Session;
  taskBase?: string;
  preferTaskBase?: boolean;
  preferReportedBase?: boolean;
  events?: SessionEvent[];
  onFeedback?: (feedback: DiffFeedback) => void;
}) {
  const { rpc } = useApp();
  const loadSources = useCallback((sessionId: string) =>
    rpc<ConversationChangeSources | null>("session.changeSources", { sessionId }), [rpc]);
  const loadDiff = useCallback((sessionId: string, source: ConversationChangeSource) =>
    rpc<ConversationChangeDiff | null>("session.changes", { sessionId, source }), [rpc]);
  const turnLabels = useMemo(() => {
    const labels: Record<string, string> = {};
    for (const event of events ?? []) {
      if (event.kind !== "turn_completed") continue;
      const id = (event.data as { checkpointTurnId?: string } | undefined)?.checkpointTurnId;
      if (id) labels[id] = t("回合 · {0}", clockTime(event.createdAt));
    }
    return labels;
  }, [events]);
  const revision = events?.reduce<number | undefined>((last, event) =>
    event.kind === "turn_completed" ? event.seq : last, undefined)
    ?? (session.status === "waiting_input" ? session.updatedAt : session.id);
  return <ConversationChanges sessionId={session.id} loadSources={loadSources} loadDiff={loadDiff}
    taskBase={taskBase} preferTaskBase={preferTaskBase} preferReportedBase={preferReportedBase}
    revision={revision} turnLabels={turnLabels} onFeedback={onFeedback} />;
}
