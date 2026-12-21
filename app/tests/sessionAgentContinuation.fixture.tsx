import { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import type { Bootstrap, Session, SessionEvent } from "../src/protocol";
import { AppProvider, useApp } from "../src/state";
import StandaloneChat from "../src/components/StandaloneChat";
import { PersonalProjectDialog } from "../src/components/PersonalProjectDialog";
import { RoutineEditor } from "../src/components/RoutineEditor";
import "../src/styles.css";
import "../src/theme.css";
import "../src/styles/t3-chat.css";

const at = "2026-12-20T08:00:00Z";

const baseAgent = {
  archived: false,
  title: "Fixture specialist",
  description: "",
  avatar: "",
  runtime: "fake",
  model: "fake-smart",
  effort: "medium",
  approvalReviewer: "user",
  systemPrompt: "",
  skills: [],
  skillIsolation: true,
  inheritGlobalMemory: true,
  permissions: { canWrite: true, canRunCommands: true, canNetwork: true, allowedMachines: ["local"] },
  bot: null,
  createdAt: at,
  updatedAt: at,
};

const agents = [
  { ...baseAgent, id: "primary", name: "Active Agent", color: "#0a84ff" },
  { ...baseAgent, id: "alternate", name: "Another Agent", color: "#34c759" },
  { ...baseAgent, id: "retired", name: "Retired Agent", color: "#ff9500", archived: true },
];

const baseGroup = {
  archived: false,
  emoji: "🧪",
  color: "#5856d6",
  description: "",
  leadAgentId: "primary",
  grantedSkills: [],
  allowedWorkspaceIds: [],
  restrictWorkspaces: false,
  permissions: { canWrite: true, canRunCommands: true, canNetwork: true },
  rules: [],
  createdAt: at,
  updatedAt: at,
};
const groups = [
  { ...baseGroup, id: "active-group", name: "Active Group" },
  { ...baseGroup, id: "archived-group", name: "Retired Group", archived: true },
];

const baseSession = {
  todoId: null,
  groupId: null,
  membershipId: null,
  workspaceId: null,
  worktreePath: null,
  branch: null,
  runtime: "fake",
  model: "fake-smart",
  effort: "medium",
  reasoningEffort: null,
  sidebar: null,
  nativeSessionId: null,
  turnId: null,
  pendingApproval: null,
  unread: false,
  eventCount: 1,
  createdAt: at,
  updatedAt: at,
  lastEventAt: at,
  defaultApprovalReviewer: "user",
};

const sessions: Session[] = [
  {
    ...baseSession,
    id: "archived-deleted",
    title: "Legacy archived conversation",
    agentId: "legacy",
    agentNameSnapshot: "Legacy Agent",
    agentColorSnapshot: "#8e8e93",
    status: "archived",
  },
  {
    ...baseSession,
    id: "archived-retired",
    title: "Retired agent conversation",
    agentId: "retired",
    agentNameSnapshot: "Retired Agent",
    agentColorSnapshot: "#ff9500",
    status: "archived",
  },
  {
    ...baseSession,
    id: "active-missing",
    title: "Active missing agent conversation",
    agentId: "legacy",
    agentNameSnapshot: "Legacy Agent",
    agentColorSnapshot: "#8e8e93",
    status: "waiting_input",
  },
] as Session[];

const routine = {
  id: "routine-archived",
  title: "Archived routine",
  prompt: "Check the fixture",
  cadence: "daily",
  timezone: "UTC",
  firstRunAt: "2030-01-01T09:00:00Z",
  enabled: true,
  nextRunAt: null,
  lastRunAt: null,
  lastTodoId: null,
  todoId: null,
  groupId: "archived-group",
  agentId: null,
  projectId: null,
  workspaceId: null,
  originSessionId: null,
  lastError: null,
  createdAt: at,
  updatedAt: at,
};

const snapshot = {
  settings: {
    onboarded: true,
    theme: "dark",
    defaultAgentId: "primary",
    defaultGroupId: "active-group",
  },
  agents,
  groups,
  memberships: [],
  router: null,
  workspaces: [{ id: "repo", name: "Fixture repository", path: "/fixture/repo", kind: "repo" }],
  projects: [{ id: "personal", name: "个人待办", isDefault: true, archived: false, workspaceId: "repo" }],
  todos: [],
  sessions,
  inbox: [],
  routines: [routine],
  memories: [],
  pendingActions: [],
  runtimes: [],
  machines: [],
  sources: [],
  appVersion: "test",
  home: "/fixture",
};

type Fixture = {
  snapshot: typeof snapshot;
  calls: Array<{ method: string; params: Record<string, unknown> }>;
  unexpected: string[];
  sent: Record<string, unknown>[];
  mode: "chat" | "project" | "routine";
  selectedId: string;
  setMode?: (mode: "chat" | "project" | "routine") => void;
  selectSession?: (id: string) => void;
  emit?: (payload: unknown) => void;
};
const fixture: Fixture = {
  snapshot,
  calls: [],
  unexpected: [],
  sent: [],
  mode: "chat",
  selectedId: "archived-deleted",
};
Object.assign(window, { continuationFixture: fixture });

const clone = <T,>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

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
    queueMicrotask(() => {
      this.readyState = FixtureSocket.OPEN;
      this.onopen?.();
    });
  }

  close() {
    this.readyState = 3;
  }

  send(message: string) {
    const { id, method, params } = JSON.parse(message);
    const rawParams = params ?? {};
    const reply = (result: unknown) => this.onmessage?.({
      data: JSON.stringify({ jsonrpc: "2.0", id, result }),
    });
    const fail = (code: number, message: string) => this.onmessage?.({
      data: JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } }),
    });
    fixture.calls.push({ method, params: rawParams });
    switch (method) {
      case "app.bootstrap":
        return reply(clone(fixture.snapshot));
      case "session.events": {
        const target = fixture.snapshot.sessions.find((entry) => entry.id === rawParams.sessionId);
        return reply({
          session: target ? clone(target) : undefined,
          events: target ? [{
            id: `${target.id}-seed`,
            sessionId: target.id,
            seq: 1,
            kind: "user_message",
            title: null,
            text: "Seeded history message",
            tool: null,
            status: null,
            data: {},
            createdAt: at,
          } satisfies SessionEvent] : [],
        });
      }
      case "runtime.update.status":
      case "runtime.conversationSkills":
      case "session.artifacts":
      case "todo.listCopies":
      case "delivery.due":
      case "space.list":
      case "spaceWorker.list":
        return reply([]);
      case "session.queue":
        return reply({ messages: [], paused: false, sendingId: null, error: null });
      case "session.configureTarget": {
        const target = fixture.snapshot.sessions.find((entry) => entry.id === rawParams.sessionId);
        const agent = fixture.snapshot.agents.find((entry) => entry.id === rawParams.agentId);
        if (!target || !agent) return fail(-32004, "Session or Agent not found");
        if (agent.archived) return fail(-32009, "Agent 不存在");
        target.status = "waiting_input";
        target.agentId = agent.id;
        target.runtime = agent.runtime as Session["runtime"];
        target.model = agent.model;
        target.agentNameSnapshot = agent.name;
        target.agentColorSnapshot = agent.color;
        target.updatedAt = new Date().toISOString();
        return reply(clone(target));
      }
      case "session.send":
      case "session.steer":
        fixture.sent.push(rawParams);
        return reply({});
      default:
        fixture.unexpected.push(method);
        return reply(null);
    }
  }
}
window.WebSocket = FixtureSocket as unknown as typeof WebSocket;
fixture.emit = (payload) => socket.onmessage?.({ data: JSON.stringify(payload) });

function FixtureApp() {
  const { bootstrap, connection } = useApp();
  const [mode, setMode] = useState<Fixture["mode"]>("chat");
  const [selectedId, setSelectedId] = useState("archived-deleted");
  const returnFocus = useRef<HTMLButtonElement | null>(null);
  useEffect(() => {
    fixture.setMode = setMode;
    fixture.selectSession = setSelectedId;
  }, []);
  useEffect(() => {
    fixture.mode = mode;
    fixture.selectedId = selectedId;
  }, [mode, selectedId]);

  if (connection !== "online" || !bootstrap) {
    return <output id="connection">{connection}</output>;
  }
  return (
    <>
      <output id="connection">{connection}</output>
      {mode === "project" ? (
        <PersonalProjectDialog
          project={{
            id: "fixture-project",
            name: "Fixture project",
            workspaceId: "repo",
            defaultGroupId: "archived-group",
            defaultAgentId: null,
            archived: false,
            isDefault: false,
          } as never}
          returnFocus={returnFocus}
          onClose={() => {}}
          onSaved={() => {}}
        />
      ) : mode === "routine" ? (
        <RoutineEditor routine={bootstrap.routines[0]} onClose={() => {}} />
      ) : (
        <div className="fixture-chat-shell" style={{ height: "100vh", display: "flex", flexDirection: "column" }}>
          <StandaloneChat
            key={selectedId}
            session={bootstrap.sessions.find((entry) => entry.id === selectedId)}
            independent
            onStarted={() => {}}
            onOpenTodo={() => {}}
            onProject={() => {}}
          />
        </div>
      )}
    </>
  );
}

createRoot(document.getElementById("root")!).render(
  <AppProvider>
    <FixtureApp />
  </AppProvider>,
);
