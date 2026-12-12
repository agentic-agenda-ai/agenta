import type { ConversationArtifact } from "../protocol/index.ts";

export type DraftConversationTab = { kind: "draft"; draftId: string; title?: string };
type SessionTab = { kind: "session" | "artifacts" | "changes"; sessionId: string };
export type ConversationTab =
  | SessionTab
  | DraftConversationTab
  | { kind: "artifact"; sessionId: string; artifact: ConversationArtifact };

export type ConversationTabsState = { tabs: ConversationTab[]; activeKey?: string };

export function conversationTabKey(tab: ConversationTab): string {
  if (tab.kind === "artifact") {
    return JSON.stringify([tab.kind, tab.sessionId, tab.artifact.source, tab.artifact.path]);
  }
  if (tab.kind === "draft") {
    return JSON.stringify([tab.kind, tab.draftId]);
  }
  return JSON.stringify([tab.kind, tab.sessionId]);
}

export function openConversationTab(state: ConversationTabsState, tab: ConversationTab): ConversationTabsState {
  const key = conversationTabKey(tab);
  const index = state.tabs.findIndex((entry) => conversationTabKey(entry) === key);
  if (index < 0) return { tabs: [...state.tabs, tab], activeKey: key };
  const previous = state.tabs[index];
  if (tab.kind === "artifact" && tab.artifact.line != null && previous.kind === "artifact" &&
      (previous.artifact.line !== tab.artifact.line || previous.artifact.column !== tab.artifact.column)) {
    const tabs = state.tabs.slice();
    tabs[index] = tab;
    return { tabs, activeKey: key };
  }
  return state.activeKey === key ? state : { ...state, activeKey: key };
}

export function closeConversationTab(state: ConversationTabsState, key: string): ConversationTabsState {
  const index = state.tabs.findIndex((tab) => conversationTabKey(tab) === key);
  if (index < 0) return state;
  const tabs = state.tabs.filter((_, offset) => offset !== index);
  if (state.activeKey !== key) return { ...state, tabs };
  const next = tabs[index] ?? tabs[index - 1];
  return { tabs, activeKey: next ? conversationTabKey(next) : undefined };
}

export function syncSessionTabs(
  state: ConversationTabsState,
  sessionIds: string[],
  options?: { ensureOneDraft?: boolean; initialDraftId?: string; initialDraftTitle?: string },
): ConversationTabsState {
  const validSessionIds = new Set(sessionIds);
  const kept = state.tabs.filter((tab) => tab.kind === "draft" || validSessionIds.has(tab.sessionId));
  const presentSessionTabs = new Set(
    kept.filter((tab): tab is SessionTab => tab.kind === "session").map((tab) => tab.sessionId),
  );
  const missingSessions: ConversationTab[] = [...validSessionIds]
    .filter((id) => !presentSessionTabs.has(id))
    .map((sessionId) => ({ kind: "session", sessionId }));

  // Keep session tabs positioned before trailing draft/utility tabs when appended freshly,
  // while preserving existing tab ordering if sessions were already present.
  let nextTabs: ConversationTab[];
  if (missingSessions.length > 0 && kept.length === 0) {
    nextTabs = missingSessions;
  } else if (missingSessions.length > 0) {
    const firstNonSessionIndex = kept.findIndex((tab) => tab.kind === "draft");
    if (firstNonSessionIndex >= 0) {
      nextTabs = [
        ...kept.slice(0, firstNonSessionIndex),
        ...missingSessions,
        ...kept.slice(firstNonSessionIndex),
      ];
    } else {
      nextTabs = [...kept, ...missingSessions];
    }
  } else {
    nextTabs = kept;
  }

  if (nextTabs.length === 0 && options?.ensureOneDraft) {
    nextTabs = [{
      kind: "draft",
      draftId: options.initialDraftId ?? "draft-1",
      title: options.initialDraftTitle,
    }];
  }

  if (validSessionIds.size > 1) {
    const order = new Map([...validSessionIds].map((id, idx) => [id, idx]));
    const sortedSessions = nextTabs
      .filter((tab): tab is SessionTab => tab.kind === "session")
      .sort((a, b) => (order.get(a.sessionId) ?? 0) - (order.get(b.sessionId) ?? 0));
    let sessionCursor = 0;
    nextTabs = nextTabs.map((tab) =>
      tab.kind === "session" ? sortedSessions[sessionCursor++]! : tab,
    );
  }

  const nextKeys = new Set(nextTabs.map(conversationTabKey));
  let nextActiveKey = state.activeKey;
  if (!nextActiveKey || !nextKeys.has(nextActiveKey)) {
    const previousKeys = state.tabs.map(conversationTabKey);
    const activeIndex = previousKeys.findIndex((key) => key === state.activeKey);
    nextActiveKey = activeIndex < 0 ? undefined :
      previousKeys.slice(activeIndex + 1).find((key) => nextKeys.has(key)) ??
      previousKeys.slice(0, activeIndex).reverse().find((key) => nextKeys.has(key));
    nextActiveKey ??= nextTabs[0] ? conversationTabKey(nextTabs[0]) : undefined;
  }

  const unchanged =
    nextTabs.length === state.tabs.length &&
    nextTabs.every((tab, idx) => conversationTabKey(tab) === conversationTabKey(state.tabs[idx])) &&
    nextActiveKey === state.activeKey;
  if (unchanged) return state;

  return { tabs: nextTabs, activeKey: nextActiveKey };
}

export function promoteDraftTab(
  state: ConversationTabsState,
  draftId: string,
  sessionId: string,
): ConversationTabsState {
  const draftKey = conversationTabKey({ kind: "draft", draftId });
  const sessionTab: SessionTab = { kind: "session", sessionId };
  const sessionKey = conversationTabKey(sessionTab);

  const draftIndex = state.tabs.findIndex((tab) => conversationTabKey(tab) === draftKey);
  const existingSessionIndex = state.tabs.findIndex((tab) => conversationTabKey(tab) === sessionKey);

  let nextTabs: ConversationTab[];
  if (draftIndex >= 0 && existingSessionIndex >= 0) {
    // Session tab arrived via event before promotion completed: drop the draft and move/keep the session.
    nextTabs = state.tabs.filter((_, idx) => idx !== draftIndex);
  } else if (draftIndex >= 0) {
    nextTabs = state.tabs.slice();
    nextTabs[draftIndex] = sessionTab;
  } else if (existingSessionIndex < 0) {
    nextTabs = [...state.tabs, sessionTab];
  } else {
    nextTabs = state.tabs;
  }

  const wasDraftActive = state.activeKey === draftKey;
  const nextActiveKey = wasDraftActive || !state.activeKey ? sessionKey : state.activeKey;
  return { tabs: nextTabs, activeKey: nextActiveKey };
}
