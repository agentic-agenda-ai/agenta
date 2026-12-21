import { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { ConversationSearch, type MessageTarget } from "../src/components/ConversationSearch";
import { ChatTabStrip } from "../src/components/chat/ChatTabStrip";
import { useConversationMessageSearch } from "../src/components/useConversationMessageSearch";
import { closeConversationTab, conversationTabKey, openConversationTab, type ConversationTabsState } from "../src/lib/conversation-tabs";
import type { ConversationSearchHit, Session } from "../src/protocol";
import { AppProvider, useApp } from "../src/state";
import "../src/styles.css";
import "../src/theme.css";
import "../src/styles/t3-chat.css";
import "../src/components/conversation-artifacts.css";

const ids = {
  first: "0c40454a-70d9-4749-9fd5-a47cd74dbf57",
  second: "1edcb19f-0818-46b2-885f-f17db202966c",
  pinned: "235080e7-06ad-4ed0-908c-9f59b726cc50",
  duplicate: "35f79569-46bf-4eec-b3b5-405e8d788db5",
  archived: "4ef0851e-357e-4f7a-ac47-aa93c1ceb6e3",
};
const at = "2026-12-10T08:00:00Z";
const session = (id: string, title: string, extra: Partial<Session> = {}): Session => ({
  id, title, todoId: null, agentId: "fake", groupId: null, membershipId: null,
  workspaceId: null, worktreePath: null, branch: null, runtime: "fake", model: "fake-smart", effort: "medium",
  nativeSessionId: null, turnId: null, pendingApproval: null, unread: false, eventCount: 0, status: "waiting_input",
  updatedAt: at, createdAt: at, lastEventAt: null, defaultApprovalReviewer: "user", ...extra,
});
const snapshot = {
  sessions: [
    session(ids.first, "Planning roadmap", { workspaceId: "plan" }),
    session(ids.second, "Roadmap handoff", { workspaceId: "plan", todoId: "launch", unread: true }),
    session(ids.duplicate, "Roadmap handoff", { workspaceId: "lab" }),
    session(ids.pinned, "Roadmap", { sidebar: { pinned: true } }),
    session(ids.archived, "Roadmap archive", { status: "archived" }),
  ],
  todos: [{ id: "launch", title: "Launch checklist", updatedAt: at }],
  workspaces: [{ id: "plan", name: "Planning workspace" }, { id: "lab", name: "Lab workspace" }],
};

type Read = { query: string; reply: (hits: ConversationSearchHit[]) => void; fail: () => void };
const fixture = {
  ids, reads: [] as Read[], opened: [] as MessageTarget[], selected: [] as string[],
  renamed: [] as Array<{ id: string; title: string }>, menus: [] as string[], unexpected: [] as string[],
  disconnect: () => socket?.disconnect(),
};
let socket: SearchSocket;

class SearchSocket {
  static OPEN = 1;
  static CONNECTING = 0;
  readyState = 0;
  onopen?: () => void;
  onclose?: () => void;
  onmessage?: (event: { data: string }) => void;

  constructor() {
    socket = this;
    queueMicrotask(() => { this.readyState = SearchSocket.OPEN; this.onopen?.(); });
  }

  close() { this.readyState = 3; }
  disconnect() { this.close(); this.onclose?.(); }

  send(message: string) {
    const { id, method, params } = JSON.parse(message);
    const respond = (payload: object) => this.onmessage?.({ data: JSON.stringify({ jsonrpc: "2.0", id, ...payload }) });
    if (method === "app.bootstrap") respond({ result: snapshot });
    else if (method === "runtime.update.status") respond({ result: [] });
    else if (method === "session.search") {
      fixture.reads.push({
        query: params.query,
        reply: (result) => respond({ result }),
        fail: () => respond({ error: { code: -32000, message: "Fixture search unavailable" } }),
      });
    } else {
      fixture.unexpected.push(method);
      respond({ result: null });
    }
  }
}
window.WebSocket = SearchSocket as unknown as typeof WebSocket;
Object.assign(window, { navigationFixture: fixture });

const firstTab = { kind: "session", sessionId: ids.first } as const;
const secondTab = { kind: "session", sessionId: ids.second } as const;
const draftTab = { kind: "draft", draftId: "draft", title: "Unsent release notes" } as const;
const changesTab = { kind: "changes", sessionId: ids.second } as const;
const defaultTabs = { tabs: [firstTab, draftTab, secondTab, changesTab], activeKey: conversationTabKey(firstTab) };

function Fixture() {
  const { bootstrap, connection, toasts } = useApp();
  const [search, setSearch] = useState(false);
  const [excluded, exclude] = useState<string>();
  const [probe, setProbe] = useState<{ query: string; scope?: string }>({ query: "" });
  const probeHits = useConversationMessageSearch(probe.query, probe.scope);
  const [tabs, setTabs] = useState<ConversationTabsState>(defaultTabs);
  const [rename, setRename] = useState<string | null>(null);
  const [writable, setWritable] = useState(true);
  const [titles, setTitles] = useState<Record<string, string>>({});
  const stripRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    Object.assign(fixture, {
      exclude, setProbe, setRename, setWritable,
      resetTabs: (onlyDraft: boolean) => setTabs(onlyDraft
        ? { tabs: [draftTab], activeKey: conversationTabKey(draftTab) }
        : defaultTabs),
    });
  }, []);
  const sessions = bootstrap?.sessions ?? [];
  return <>
    <button id="search-trigger" onClick={() => setSearch(true)}>Open search</button>
    <div style={{ width: 250 }} className="t3-chat-scope">
      <ChatTabStrip stripRef={stripRef} {...tabs}
        sessions={sessions.map((entry) => titles[entry.id] ? { ...entry, title: titles[entry.id] } : entry)}
        canCloseTab={(tab) => tab.kind !== "session"}
        renamingSessionId={rename} canRenameSession={() => writable}
        onStartRenameSession={(entry) => setRename(entry.id)} onCancelRenameSession={() => setRename(null)}
        onRenameSession={(entry, title) => {
          fixture.renamed.push({ id: entry.id, title });
          setTitles((current) => ({ ...current, [entry.id]: title }));
        }}
        onSessionContextMenu={(entry) => fixture.menus.push(entry.id)}
        onSelect={(tab) => {
          fixture.selected.push(conversationTabKey(tab));
          setTabs((current) => openConversationTab(current, tab));
        }}
        onClose={(key) => setTabs((current) => closeConversationTab(current, key))}
        onNewDraft={() => setTabs((current) => openConversationTab(current, draftTab))}
        rightSlot={<button id="tab-tools">Tab tools</button>} />
    </div>
    <button id="outside">Outside control</button>
    <output id="connection">{connection}</output>
    <output id="toasts">{toasts.length}</output>
    <output id="probe">{JSON.stringify(probeHits) ?? "pending"}</output>
    {search ? <ConversationSearch sessions={sessions.filter(({ id }) => id !== excluded)}
      close={() => setSearch(false)} open={(target) => fixture.opened.push(target)} /> : null}
  </>;
}

createRoot(document.getElementById("root")!).render(<AppProvider><Fixture /></AppProvider>);
