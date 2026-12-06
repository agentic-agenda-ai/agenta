import type { ConversationArtifact } from "../protocol/index.ts";

type SessionTab = { kind: "session" | "artifacts" | "changes"; sessionId: string };
export type ConversationTab = SessionTab | { kind: "artifact"; sessionId: string; artifact: ConversationArtifact };

export type ConversationTabsState = { tabs: ConversationTab[]; activeKey?: string };

export function conversationTabKey(tab: ConversationTab): string {
  return JSON.stringify(tab.kind === "artifact"
    ? [tab.kind, tab.sessionId, tab.artifact.source, tab.artifact.path]
    : [tab.kind, tab.sessionId]);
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
