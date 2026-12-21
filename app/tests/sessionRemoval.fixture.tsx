import { useEffect } from "react";
import { createRoot } from "react-dom/client";
import type { Bootstrap, Session, SessionEvent } from "../src/protocol";
import { AppProvider, useApp } from "../src/state";

const at = "2026-12-04T08:00:00Z";
const session = (id: string, title: string): Session => ({
  id, title, todoId: null, agentId: "fake", groupId: null, membershipId: null,
  workspaceId: null, worktreePath: null, branch: null, runtime: "fake", model: "fake-smart",
  effort: "medium", nativeSessionId: null, turnId: null, pendingApproval: null, unread: false,
  eventCount: 2, status: "waiting_input", updatedAt: at, createdAt: at, lastEventAt: at,
  defaultApprovalReviewer: "user",
});
const event = (sessionId: string, seq: number): SessionEvent => ({
  id: `${sessionId}-${seq}`, sessionId, seq, kind: "user_message", title: null,
  text: `Message ${seq}`, tool: null, status: null, data: {}, createdAt: at,
});
const clone = <T,>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

const snapshot: Bootstrap = {
  settings: { onboarded: true, theme: "dark" } as Bootstrap["settings"],
  agents: [], groups: [], memberships: [], router: null, workspaces: [], todos: [],
  sessions: [session("s1", "First session"), session("s2", "Second session")],
  inbox: [], routines: [], memories: [], pendingActions: [], runtimes: [], machines: [],
  sources: [], appVersion: "test", home: "/fixture",
};

type Fixture = {
  calls: Array<{ method: string; params: Record<string, unknown> }>;
  unexpected: string[];
  events: Record<string, SessionEvent[]>;
  holdBootstrap: boolean;
  pendingBootstrap: (() => void) | null;
  holdEvents: string | null;
  pendingEvents: (() => void) | null;
  emit: (payload: unknown) => void;
  refresh?: () => Promise<void>;
  loadEvents?: (sessionId: string) => Promise<void>;
  rpc?: (method: string, params?: unknown) => Promise<unknown>;
};
const fixture: Fixture = {
  calls: [], unexpected: [], events: { s1: [event("s1", 10), event("s1", 11)], s2: [event("s2", 20)] },
  holdBootstrap: false, pendingBootstrap: null, holdEvents: null, pendingEvents: null,
  emit: () => {},
};
Object.assign(window, { sessionRemovalFixture: fixture });

let socket: FixtureSocket;
class FixtureSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  readyState = 0;
  onopen?: () => void;
  onclose?: () => void;
  onmessage?: (message: { data: string }) => void;

  constructor() {
    socket = this;
    queueMicrotask(() => { this.readyState = FixtureSocket.OPEN; this.onopen?.(); });
  }

  close() { this.readyState = 3; }

  emit(payload: unknown) {
    this.onmessage?.({ data: JSON.stringify(payload) });
  }

  send(message: string) {
    const { id, method, params } = JSON.parse(message);
    const respond = (payload: object) => this.onmessage?.({ data: JSON.stringify({ jsonrpc: "2.0", id, ...payload }) });
    const reply = (result: unknown) => respond({ result });
    fixture.calls.push({ method, params: params ?? {} });
    switch (method) {
      case "app.bootstrap": {
        const stale = clone(snapshot);
        if (fixture.holdBootstrap) {
          fixture.holdBootstrap = false;
          fixture.pendingBootstrap = () => reply(stale);
          return;
        }
        return reply(stale);
      }
      case "session.events": {
        const target = snapshot.sessions.find((entry) => entry.id === params.sessionId);
        const result = {
          session: target ? clone(target) : target,
          events: clone(fixture.events[params.sessionId] ?? []),
        };
        if (fixture.holdEvents === params.sessionId) {
          fixture.holdEvents = null;
          fixture.pendingEvents = () => reply(result);
          return;
        }
        return reply(result);
      }
      case "session.delete":
        snapshot.sessions = snapshot.sessions.filter((entry) => entry.id !== params.sessionId);
        this.emit({ type: "sessionRemoved", id: params.sessionId });
        return reply({ ok: true });
      case "runtime.update.status":
        return reply([]);
      default:
        fixture.unexpected.push(method);
        return reply(null);
    }
  }
}
fixture.emit = (payload) => socket.emit(payload);
window.WebSocket = FixtureSocket as unknown as typeof WebSocket;

function Probe() {
  const { bootstrap, eventsBySession, historyStart, connection, refresh, loadEvents, rpc } = useApp();
  useEffect(() => {
    fixture.refresh = refresh;
    fixture.loadEvents = loadEvents;
    fixture.rpc = (method, params) => rpc(method, params);
  });
  const sessions = bootstrap?.sessions ?? [];
  return <>
    <output id="connection">{connection}</output>
    <ul id="sessions">{sessions.map((entry) => <li key={entry.id} data-session={entry.id}>{entry.id}</li>)}</ul>
    <ul id="events">{Object.entries(eventsBySession).map(([id, list]) =>
      <li key={id} data-events={id}>{list.length}</li>)}</ul>
    <output id="history-start">{JSON.stringify(historyStart)}</output>
  </>;
}

createRoot(document.getElementById("root")!).render(
  <AppProvider><Probe /></AppProvider>,
);
