import { useState } from "react";
import { createRoot } from "react-dom/client";
import { AgentsView } from "../src/components/AgentsView";
import { GroupsView } from "../src/components/GroupsView";
import { AppProvider, useApp } from "../src/state";
import "../src/styles.css";
import "../src/theme.css";
import "../src/styles/t3-chat.css";

const at = "2026-12-06T08:00:00Z";
const clone = <T,>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
const now = () => new Date().toISOString();

const permissions = { canWrite: true, canNetwork: true, canRunCommands: true, allowedMachines: ["local"] };

const makeAgent = (overrides: Record<string, unknown>) => ({
  archived: false,
  id: "",
  name: "",
  title: "",
  description: "",
  avatar: "",
  color: "#0a84ff",
  codexAccountId: null,
  runtime: "antigravity",
  model: "gemini-4-neon",
  effort: "medium",
  reasoningEffort: "medium",
  approvalReviewer: "user",
  defaultPermissionMode: null,
  antigravityPermissionMode: null,
  dshPermissionMode: null,
  systemPrompt: "",
  skills: [],
  skillIsolation: false,
  inheritGlobalMemory: true,
  permissions,
  bot: null,
  createdAt: at,
  updatedAt: at,
  ...overrides,
});

const makeGroup = (overrides: Record<string, unknown>) => ({
  archived: false,
  id: "",
  name: "",
  emoji: "🛠️",
  color: "#0a84ff",
  description: "",
  leadAgentId: "",
  grantedSkills: [],
  allowedWorkspaceIds: ["ws-repo"],
  restrictWorkspaces: true,
  permissions: { canWrite: true, canNetwork: true, canRunCommands: true },
  rules: ["先读后写"],
  createdAt: at,
  updatedAt: at,
  ...overrides,
});

const modeCatalog: Record<string, Array<Record<string, unknown>>> = {
  antigravity: [
    { value: "default", name: "需审批", description: "执行命令和修改文件前询问。", switchScope: "hot", elevated: false },
    { value: "accept-edits", name: "自动接受编辑", switchScope: "hot", elevated: false },
    { value: "auto", name: "自动", switchScope: "hot", elevated: false },
    {
      value: "native-full-access",
      name: "完全访问（Turbo / 跳过确认）",
      description: "以 --dangerously-skip-permissions 启动，自动批准全部工具操作。",
      switchScope: "reconnect_idle",
      elevated: true,
    },
    { value: "plan", name: "计划模式", switchScope: "hot", elevated: false },
  ],
  codex: [
    { value: "ask-for-approval", name: "需审批", switchScope: "hot", elevated: false },
    { value: "auto-accept-edits", name: "自动接受编辑", switchScope: "hot", elevated: false },
    { value: "approve-for-me", name: "自动", switchScope: "hot", elevated: false },
    { value: "full-access", name: "完全访问", switchScope: "hot", elevated: true },
    { value: "read-only", name: "只读模式", switchScope: "hot", elevated: false },
  ],
  claude: [
    { value: "default", name: "需审批", switchScope: "hot", elevated: false },
    { value: "acceptEdits", name: "自动接受编辑", switchScope: "hot", elevated: false },
    { value: "plan", name: "计划模式", switchScope: "hot", elevated: false },
    { value: "bypassPermissions", name: "完全访问", switchScope: "hot", elevated: true },
  ],
  dsh: [
    { value: "read-only", name: "只读", switchScope: "launch_only", elevated: false },
    { value: "workspace-write", name: "工作区访问", switchScope: "launch_only", elevated: false },
    { value: "danger-full-access", name: "完全访问", switchScope: "launch_only", elevated: true },
    { value: "team-sandbox", name: null, switchScope: "launch_only", elevated: false },
  ],
};

const runtimes = [
  {
    kind: "codex", name: "Codex", enabled: true, available: true, adapterReady: true, loggedIn: true,
    authStatus: null, path: "/fixture/codex",
    models: [{ id: "gpt-5", name: "GPT-5", efforts: ["medium"], isDefault: true }],
    capabilities: { accountIsolation: "home_dir_override" },
  },
  {
    kind: "antigravity", name: "Antigravity", enabled: true, available: true, adapterReady: true, loggedIn: true,
    authStatus: null, path: "/fixture/antigravity",
    models: [{ id: "gemini-4-neon", name: "Gemini 4 Neon", efforts: ["low", "medium", "high"], defaultEffort: "high", isDefault: true }],
    capabilities: {},
  },
  {
    kind: "claude", name: "Claude Code", enabled: true, available: true, adapterReady: true, loggedIn: true,
    authStatus: null, path: "/fixture/claude",
    models: [{ id: "claude-sonnet", name: "Claude Sonnet", efforts: ["medium"], isDefault: true }],
    capabilities: {},
  },
  {
    kind: "dsh", name: "DSH", enabled: true, available: true, adapterReady: true, loggedIn: true,
    authStatus: null, path: "/fixture/dsh",
    models: [{ id: "dsh-fast", name: "DeepSeek", efforts: ["medium"], isDefault: true }],
    capabilities: {},
  },
];

const snapshot = {
  codexAccounts: [],
  settings: {
    onboarded: true,
    defaultAgentId: "agent-antigravity",
    defaultGroupId: "group-dev",
    routerAgentId: "agent-antigravity",
    defaultWorkspaceId: "ws-repo",
    defaultTodoCheckoutMode: "worktree",
    inputCommands: [],
    quietHours: null,
    weeklyReview: true,
    chiefReview: false,
    runtimeConfig: {},
    runtimeEnv: {},
    theme: "dark",
    captureShortcut: "",
    agentaHome: "/fixture",
    createdAt: at,
  },
  agents: [
    makeAgent({
      id: "agent-antigravity",
      name: "Antigravity 历史",
      title: "历史权限回显",
      runtime: "antigravity",
      model: "gemini-4-neon",
      antigravityPermissionMode: "auto",
      defaultPermissionMode: null,
    }),
    makeAgent({
      id: "agent-codex",
      name: "Codex 历史",
      title: "旧审批方式回显",
      runtime: "codex",
      model: "gpt-5",
      approvalReviewer: "auto_review",
      defaultPermissionMode: null,
    }),
    makeAgent({
      id: "agent-claude",
      name: "Claude 高权限",
      title: "风险提示",
      runtime: "claude",
      model: "claude-sonnet",
      defaultPermissionMode: "bypassPermissions",
    }),
    makeAgent({
      id: "agent-dsh",
      name: "DSH 自定义",
      title: "未知预设回显",
      runtime: "dsh",
      model: "dsh-fast",
      defaultPermissionMode: "team-sandbox",
    }),
  ],
  groups: [
    makeGroup({
      id: "group-dev",
      name: "研发组",
      leadAgentId: "agent-antigravity",
      description: "负责日常研发。",
    }),
  ],
  memberships: [
    { id: "mem-antigravity-dev", agentId: "agent-antigravity", groupId: "group-dev", role: "lead", duty: "拆解与验收", extraSkills: [] },
    { id: "mem-codex-dev", agentId: "agent-codex", groupId: "group-dev", role: "member", duty: "实现与测试", extraSkills: [] },
  ],
  router: { agentId: "agent-antigravity", rules: [] },
  workspaces: [{
    id: "ws-repo", name: "Agenta 仓库", path: "/fixture/agenta", kind: "repo",
    gitRemote: "git@example.test:agenta.git", defaultBranch: "main", defaultGroupId: "group-dev", createdAt: at,
  }],
  projects: [],
  todos: [],
  sessions: [],
  inbox: [],
  routines: [],
  memories: [],
  pendingActions: [],
  runtimes,
  machines: [],
  sources: [],
  appVersion: "test",
  home: "/fixture",
};

const initialAgents = clone(snapshot.agents);
const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
const unexpected: string[] = [];
let agentSequence = 0;

function catalogReply(params: Record<string, unknown>) {
  const requestedAgent = snapshot.agents.find((entry) => entry.id === params.agentId);
  const runtime = String(params.runtimeOverride ?? requestedAgent?.runtime ?? "");
  const choices = modeCatalog[runtime] ?? [];
  return {
    status: "ready",
    modelChoices: [],
    commands: [],
    options: choices.length ? [{
      id: "mode",
      category: "mode",
      name: "Mode",
      currentValue: choices[0].value,
      choices: choices.map((choice) => ({ ...choice })),
    }] : [],
  };
}

let socket: FixtureSocket;
const fixture = {
  calls,
  snapshot,
  unexpected,
  keepOnlyAgents(ids: string[]) {
    snapshot.agents = snapshot.agents.filter((agent) => ids.includes(agent.id));
    socket.emit({ type: "bootstrap", bootstrap: clone(snapshot) });
  },
  restoreAgents() {
    snapshot.agents = clone(initialAgents);
    socket.emit({ type: "bootstrap", bootstrap: clone(snapshot) });
  },
};
Object.assign(window, { agentPermissionModesFixture: fixture });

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
    const { id, method, params = {} } = JSON.parse(message);
    const respond = (payload: object) => this.onmessage?.({ data: JSON.stringify({ jsonrpc: "2.0", id, ...payload }) });
    const reply = (result: unknown) => respond({ result });
    const reject = (error: string) => respond({ error: { code: -32000, message: error } });
    calls.push({ method, params });
    try {
      switch (method) {
        case "app.bootstrap": return reply(clone(snapshot));
        case "runtime.update.status": return reply([]);
        case "skills.list": return reply([]);
        case "delivery.due": return reply([]);
        case "space.list": return reply([]);
        case "spaceWorker.list": return reply([]);
        case "app.storageStats": return reply({ sizeBytes: 1024, reclaimableBytes: 0, busy: false });
        case "runtime.conversationCatalog": return reply(catalogReply(params));
        case "agent.update": {
          const agent = snapshot.agents.find((entry) => entry.id === params.agentId);
          if (!agent) return reject("Agent 不存在");
          for (const [key, value] of Object.entries(params)) {
            if (key === "agentId" || value === undefined || value === null) continue;
            (agent as Record<string, unknown>)[key] = value;
          }
          if (Object.hasOwn(params, "defaultPermissionMode")) {
            // Sending the mode field (including explicit null) retires the historical
            // per-runtime fallbacks, matching the daemon's update semantics.
            if (params.defaultPermissionMode === null) delete (agent as Record<string, unknown>).defaultPermissionMode;
            else (agent as Record<string, unknown>).defaultPermissionMode = params.defaultPermissionMode;
            delete (agent as Record<string, unknown>).antigravityPermissionMode;
            delete (agent as Record<string, unknown>).dshPermissionMode;
            agent.approvalReviewer = "user";
          }
          agent.updatedAt = now();
          return reply(clone(agent));
        }
        case "agent.create": {
          const id = `agent-created-${++agentSequence}`;
          const created = makeAgent({
            id,
            name: params.name,
            title: params.title ?? "",
            description: params.description ?? "",
            color: params.color ?? "#30d158",
            runtime: params.runtime,
            model: params.model,
            effort: params.effort ?? "medium",
            reasoningEffort: params.reasoningEffort ?? params.effort ?? "medium",
            approvalReviewer: params.approvalReviewer ?? "user",
            defaultPermissionMode: params.defaultPermissionMode ?? null,
            codexAccountId: params.codexAccountId ?? null,
            systemPrompt: params.systemPrompt ?? "",
            permissions: params.permissions ?? permissions,
            inheritGlobalMemory: params.inheritGlobalMemory ?? true,
          });
          snapshot.agents.push(created);
          return reply(clone(created));
        }
        case "group.update": {
          const group = snapshot.groups.find((entry) => entry.id === params.groupId);
          if (!group) return reject("小组不存在");
          for (const [key, value] of Object.entries(params)) {
            if (key === "groupId" || value === undefined || value === null) continue;
            (group as Record<string, unknown>)[key] = value;
          }
          group.updatedAt = now();
          return reply(clone(group));
        }
        default:
          unexpected.push(method);
          return reply(null);
      }
    } catch (error) {
      return reject(error instanceof Error ? error.message : String(error));
    }
  }
}

window.WebSocket = FixtureSocket as unknown as typeof WebSocket;
void socket;

function Harness() {
  const { bootstrap, toasts } = useApp();
  const [view, setView] = useState<"agents" | "groups">("agents");
  if (!bootstrap) return null;
  return (
    <>
      <nav>
        <button type="button" data-view="agents" onClick={() => setView("agents")}>agents</button>
        <button type="button" data-view="groups" onClick={() => setView("groups")}>groups</button>
      </nav>
      <main style={{ height: "92vh", overflow: "auto" }}>
        {view === "agents" ? (
          <AgentsView initialWorkerAgentId="agent-antigravity" onOpenSession={() => {}} />
        ) : (
          <GroupsView initialGroupId="group-dev" />
        )}
      </main>
      {toasts.map((toast) => <div key={toast.id} data-toast={toast.level}>{toast.message}</div>)}
    </>
  );
}

createRoot(document.getElementById("root")!).render(
  <AppProvider>
    <Harness />
  </AppProvider>,
);
