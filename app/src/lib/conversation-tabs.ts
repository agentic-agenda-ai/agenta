import type { ConversationArtifact, ExternalFileView } from "../protocol/index.ts";

export type DraftConversationTab = { kind: "draft"; draftId: string; title?: string };
type SessionTab = { kind: "session" | "artifacts" | "changes"; sessionId: string };
export type ConversationTab =
  | SessionTab
  | DraftConversationTab
  | { kind: "artifact"; sessionId: string; artifact: ConversationArtifact }
  | { kind: "file"; sessionId: string; file: ExternalFileView };

export type ConversationTabsState = { tabs: ConversationTab[]; activeKey?: string };

export const closedSessionTabsStoragePrefix = "agenta:closed-session-tabs:v1:";
export const activeDraftStoragePrefix = "agenta:todo-active-draft:v1:";

export function closedSessionTabsKey(todoId: string): string {
  return `${closedSessionTabsStoragePrefix}${todoId}`;
}

export function activeDraftKey(todoId: string): string {
  return `${activeDraftStoragePrefix}${todoId}`;
}

function tabStorage(): Pick<Storage, "getItem" | "setItem" | "removeItem"> | undefined {
  try {
    return typeof localStorage === "undefined" ? undefined : localStorage;
  } catch {
    return undefined;
  }
}

const openedMemberTabsKey = (todoId: string) => `agenta:opened-member-tabs:v1:${todoId}`;

export function readClosedSessionTabs(todoId: string, storage?: Pick<Storage, "getItem">) {
  return readTabIds(closedSessionTabsKey(todoId), storage);
}

export function writeClosedSessionTabs(todoId: string, ids: ReadonlySet<string>, storage?: Pick<Storage, "setItem" | "removeItem">) {
  writeTabIds(closedSessionTabsKey(todoId), ids, storage);
}

export function readOpenedMemberTabs(todoId: string) {
  return readTabIds(openedMemberTabsKey(todoId));
}

export function writeOpenedMemberTabs(todoId: string, ids: ReadonlySet<string>) {
  writeTabIds(openedMemberTabsKey(todoId), ids);
}

function readTabIds(
  key: string,
  storage: Pick<Storage, "getItem"> | undefined = tabStorage(),
): Set<string> {
  if (!storage) return new Set();
  try {
    const parsed: unknown = JSON.parse(storage.getItem(key) ?? "[]");
    return new Set(Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === "string") : []);
  } catch {
    return new Set();
  }
}

function writeTabIds(
  key: string,
  sessionIds: ReadonlySet<string>,
  storage: Pick<Storage, "setItem" | "removeItem"> | undefined = tabStorage(),
): void {
  if (!storage) return;
  try {
    if (!sessionIds.size) storage.removeItem(key);
    else storage.setItem(key, JSON.stringify([...sessionIds]));
  } catch {
    // A full or disabled localStorage must not break tab navigation.
  }
}

export function readActiveDraftId(
  todoId: string,
  storage: Pick<Storage, "getItem"> | undefined = tabStorage(),
): string | undefined {
  if (!storage) return undefined;
  try {
    const value = storage.getItem(activeDraftKey(todoId));
    return typeof value === "string" && value.trim() ? value : undefined;
  } catch {
    return undefined;
  }
}

export function writeActiveDraftId(
  todoId: string,
  draftId: string | undefined,
  storage: Pick<Storage, "setItem" | "removeItem"> | undefined = tabStorage(),
): void {
  if (!storage) return;
  try {
    if (!draftId) storage.removeItem(activeDraftKey(todoId));
    else storage.setItem(activeDraftKey(todoId), draftId);
  } catch {
    // Unavailable storage must not break draft selection.
  }
}

export type ConversationUtilityTab =
  | { kind: "artifacts" | "changes"; sessionId: string }
  | { kind: "artifact"; sessionId: string; artifact: ConversationArtifact };

export type CachedConversationUtilityTabs = {
  tabs: ConversationUtilityTab[];
  activeKey?: string;
};

export function isConversationUtilityTab(tab: ConversationTab): tab is ConversationUtilityTab {
  return tab.kind === "artifact" || tab.kind === "artifacts" || tab.kind === "changes";
}

// Window-scoped only: remember utility tabs (artifact, directory, changes) and
// their active selection without persisting session/draft tabs or file contents.
// Read-only file tabs are deliberately excluded so they never reopen by
// themselves when the user returns to a Todo.
const windowUtilityTabs = new Map<string, CachedConversationUtilityTabs>();

export function readWindowConversationUtilityTabs(todoId: string): CachedConversationUtilityTabs | undefined {
  const cached = windowUtilityTabs.get(todoId);
  return cached ? { tabs: cached.tabs.slice(), activeKey: cached.activeKey } : undefined;
}

export function writeWindowConversationUtilityTabs(
  todoId: string,
  tabs: readonly ConversationUtilityTab[],
  activeKey?: string,
): void {
  if (!tabs.length) {
    windowUtilityTabs.delete(todoId);
    return;
  }
  windowUtilityTabs.delete(todoId);
  windowUtilityTabs.set(todoId, { tabs: tabs.slice(), activeKey });
  if (windowUtilityTabs.size > 100) windowUtilityTabs.delete(windowUtilityTabs.keys().next().value!);
}

export function mergeUtilityTabs(
  state: ConversationTabsState,
  cached: CachedConversationUtilityTabs | undefined,
  activate = false,
): ConversationTabsState {
  if (!cached?.tabs.length) return state;
  let tabs = state.tabs;
  let changed = false;
  const keys = new Set(tabs.map(conversationTabKey));
  for (const tab of cached.tabs) {
    const key = conversationTabKey(tab);
    if (keys.has(key)) continue;
    keys.add(key);
    tabs = [...tabs, tab];
    changed = true;
  }
  const activeKey = activate && cached.activeKey && keys.has(cached.activeKey)
    ? cached.activeKey
    : state.activeKey;
  if (!changed && activeKey === state.activeKey) return state;
  return { tabs, activeKey };
}

function draftSequence(id: string): number | undefined {
  const match = /^draft-(\d+)$/.exec(id);
  return match ? Number(match[1]) : undefined;
}

export function compareDraftIds(a: string, b: string): number {
  const left = draftSequence(a);
  const right = draftSequence(b);
  if (left !== undefined && right !== undefined) return left - right;
  if (left !== undefined) return -1;
  if (right !== undefined) return 1;
  return a.localeCompare(b);
}

export function nextDraftId(existing: Iterable<string>): string {
  const ids = new Set(existing);
  let max = 1;
  for (const id of ids) {
    const sequence = draftSequence(id);
    if (sequence !== undefined) max = Math.max(max, sequence);
  }
  let next = max + 1;
  while (ids.has(`draft-${next}`)) next += 1;
  return `draft-${next}`;
}

export function conversationTabKey(tab: ConversationTab): string {
  if (tab.kind === "artifact") {
    return JSON.stringify([tab.kind, tab.sessionId, tab.artifact.source, tab.artifact.path]);
  }
  if (tab.kind === "file") {
    // One read-only tab per absolute path, shared across sessions.
    return JSON.stringify([tab.kind, tab.file.path]);
  }
  if (tab.kind === "draft") {
    return JSON.stringify([tab.kind, tab.draftId]);
  }
  return JSON.stringify([tab.kind, tab.sessionId]);
}

export function externalFileTabTitle(file: Pick<ExternalFileView, "path" | "title">) {
  return file.title || file.path.split("/").at(-1) || file.path;
}

// External files all share the `file` tab kind, so disambiguate equal basenames
// by their shortest unique parent suffix, mirroring artifact tabs.
export function disambiguateExternalFileLabels(files: readonly Pick<ExternalFileView, "path" | "title">[]) {
  const labels = new Map<string, string>();
  const grouped = new Map<string, Pick<ExternalFileView, "path" | "title">[]>();
  for (const file of files) {
    const name = externalFileTabTitle(file);
    const group = grouped.get(name) ?? [];
    group.push(file);
    grouped.set(name, group);
  }
  for (const group of grouped.values()) {
    if (group.length < 2) continue;
    const counts = new Map<string, number>();
    const directories = new Set<string>();
    const paths = group.map(({ path }) => {
      const parts = path.split("/").slice(0, -1).filter(Boolean);
      const suffixes = parts.map((_, i) => parts.slice(-i - 1).join("/"));
      const dir = parts.join("/") || ".";
      if (!directories.has(dir)) {
        directories.add(dir);
        for (const suffix of suffixes) counts.set(suffix, (counts.get(suffix) ?? 0) + 1);
      }
      return { suffixes, dir };
    });
    for (const [i, file] of group.entries()) {
      const { suffixes, dir } = paths[i];
      const unique = suffixes.find((suffix) => counts.get(suffix) === 1);
      labels.set(file.path, unique ?? (dir === "." ? "./" : "./" + dir));
    }
  }
  return labels;
}

export function isHtmlArtifact(artifact: ConversationArtifact) {
  return artifact.format === "text" && /\.html?$/i.test(artifact.path);
}

export function openConversationTab(state: ConversationTabsState, tab: ConversationTab): ConversationTabsState {
  const key = conversationTabKey(tab);
  const index = state.tabs.findIndex((entry) => conversationTabKey(entry) === key);
  if (index < 0) return { tabs: [...state.tabs, tab], activeKey: key };
  const previous = state.tabs[index];
  if (tab.kind === "artifact" && previous.kind === "artifact" &&
      (tab.artifact.line != null || isHtmlArtifact(tab.artifact)) &&
      (previous.artifact.line !== tab.artifact.line || previous.artifact.column !== tab.artifact.column)) {
    const tabs = state.tabs.slice();
    tabs[index] = tab;
    return { tabs, activeKey: key };
  }
  if (tab.kind === "file" && previous.kind === "file") {
    const refreshed = previous.sessionId !== tab.sessionId ||
      previous.file.line !== tab.file.line ||
      previous.file.column !== tab.file.column ||
      previous.file.updatedAt !== tab.file.updatedAt ||
      previous.file.format !== tab.file.format ||
      previous.file.title !== tab.file.title ||
      previous.file.displayPath !== tab.file.displayPath;
    if (refreshed) {
      const tabs = state.tabs.slice();
      tabs[index] = tab;
      return { tabs, activeKey: key };
    }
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
  options?: {
    ensureOneDraft?: boolean;
    initialDraftId?: string;
    initialDraftTitle?: string;
    closedSessionIds?: ReadonlySet<string>;
    collapsedSessionIds?: ReadonlySet<string>;
    draftIds?: readonly string[];
  },
): ConversationTabsState {
  const validSessionIds = new Set(sessionIds);
  const closed = options?.closedSessionIds;
  const collapsed = options?.collapsedSessionIds;
  const closedSessions = [...validSessionIds].filter((id) => closed?.has(id));
  const visibleClosedSessions = closedSessions.filter((id) => !collapsed?.has(id));
  const openSessions = [...validSessionIds].filter((id) => !closed?.has(id) && !collapsed?.has(id));
  const contentDraftIds = options?.draftIds ? [...new Set(options.draftIds)] : undefined;
  const contentDraftIdSet = contentDraftIds ? new Set(contentDraftIds) : undefined;
  const activeTab = state.tabs.find((tab) => conversationTabKey(tab) === state.activeKey);
  const activeDraftId = activeTab?.kind === "draft" ? activeTab.draftId : undefined;
  const hasDraft = state.tabs.some((tab) => tab.kind === "draft") || Boolean(contentDraftIds?.length);
  // A closed session stays collapsed unless hiding it would empty the strip.
  const keepClosedId = visibleClosedSessions.length > 0 && openSessions.length === 0 && !hasDraft
    ? visibleClosedSessions[visibleClosedSessions.length - 1]
    : undefined;
  const hiddenSessionIds = new Set(closedSessions.filter((id) => id !== keepClosedId));
  const seenDraftIds = new Set<string>();
  const kept = state.tabs.filter((tab) => {
    if (tab.kind === "draft") {
      if (seenDraftIds.has(tab.draftId)) return false;
      seenDraftIds.add(tab.draftId);
      if (!contentDraftIdSet) return true;
      // Keep content-bearing drafts and the active draft; empty inactive drafts do not accumulate.
      return contentDraftIdSet.has(tab.draftId) || tab.draftId === activeDraftId;
    }
    if (!validSessionIds.has(tab.sessionId) || hiddenSessionIds.has(tab.sessionId)) return false;
    // Collapsed members only hide their session tab; open artifact/change tabs stay.
    return tab.kind !== "session" || !collapsed?.has(tab.sessionId);
  });
  const presentSessionTabs = new Set(
    kept.filter((tab): tab is SessionTab => tab.kind === "session").map((tab) => tab.sessionId),
  );
  const missingSessions: ConversationTab[] = [...validSessionIds]
    .filter((id) => !hiddenSessionIds.has(id) && !collapsed?.has(id) && !presentSessionTabs.has(id))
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

  if (nextTabs.length === 0 && options?.ensureOneDraft && !contentDraftIds?.length) {
    nextTabs = [{
      kind: "draft",
      draftId: options.initialDraftId ?? "draft-1",
      title: options.initialDraftTitle,
    }];
  }

  if (contentDraftIds) {
    const presentDraftIds = new Set(
      nextTabs.filter((tab): tab is DraftConversationTab => tab.kind === "draft").map((tab) => tab.draftId),
    );
    const missingDrafts = contentDraftIds
      .filter((draftId) => !presentDraftIds.has(draftId))
      .map((draftId) => ({ kind: "draft" as const, draftId }));
    if (missingDrafts.length > 0) nextTabs = [...nextTabs, ...missingDrafts];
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
