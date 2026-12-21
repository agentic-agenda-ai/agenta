import { createRoot } from "react-dom/client";
import App from "../src/App";
import type { Bootstrap, RemovalImpact } from "../src/protocol";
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
  runtime: "fake",
  model: "fake-smart",
  effort: "medium",
  reasoningEffort: "medium",
  approvalReviewer: "user",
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
  emoji: "🧠",
  color: "#0a84ff",
  description: "",
  leadAgentId: "",
  grantedSkills: [],
  allowedWorkspaceIds: [],
  restrictWorkspaces: false,
  permissions: { canWrite: true, canNetwork: true, canRunCommands: true },
  rules: [],
  createdAt: at,
  updatedAt: at,
  ...overrides,
});

const makeSession = (overrides: Record<string, unknown>) => ({
  id: "",
  todoId: null,
  agentId: "",
  groupId: null,
  membershipId: null,
  workspaceId: null,
  worktreePath: null,
  branch: null,
  baseBranch: null,
  runtime: "fake",
  model: "fake-smart",
  effort: "medium",
  reasoningEffort: "medium",
  codexOptions: null,
  acpOptions: null,
  status: "waiting_input",
  title: "",
  sidebar: null,
  nativeSessionId: null,
  turnId: null,
  pendingApproval: null,
  unread: false,
  eventCount: 1,
  createdAt: at,
  updatedAt: at,
  lastEventAt: null,
  lastTurnAt: null,
  defaultApprovalReviewer: "user",
  lastTurnOutcome: null,
  codexAccountId: null,
  assignment: null,
  assignmentHistory: [],
  ...overrides,
});

const makeTodo = (overrides: Record<string, unknown>) => ({
  id: "",
  projectId: null,
  title: "",
  description: "",
  doneWhen: "",
  doneWhenRevision: null,
  status: "ready",
  priority: "medium",
  quadrant: "not_urgent_important",
  dueAt: null,
  plannedStartAt: null,
  prerequisiteIds: [],
  groupId: null,
  assigneeAgentId: null,
  workspaceIds: [],
  temporaryWorkspace: false,
  checkoutMode: null,
  baseBranch: null,
  source: null,
  tags: [],
  parentId: null,
  pullRequests: [],
  needsMeReason: null,
  progress: 0,
  progressReport: null,
  planSessionId: null,
  plan: [],
  createdAt: at,
  updatedAt: at,
  completedAt: null,
  completionUnread: false,
  ...overrides,
});

const snapshot: Bootstrap = {
  codexAccounts: [],
  settings: {
    onboarded: true,
    defaultAgentId: "agent-assistant",
    defaultGroupId: "group-dev",
    routerAgentId: "agent-assistant",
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
  } as Bootstrap["settings"],
  agents: [
    makeAgent({
      id: "agent-assistant",
      name: "助手",
      title: "总管 · 默认助手",
      color: "#0a84ff",
      systemPrompt: "负责统筹与验收。",
      bot: { larkProfile: "assistant-bot", routeTo: "group", groupId: "group-dev", ownerOpenId: "ou_owner" },
    }),
    makeAgent({ id: "agent-reviewer", name: "评审员", title: "代码审查专家", color: "#bf5af2", systemPrompt: "只读审查。" }),
    makeAgent({ id: "agent-spare", name: "候补成员", title: "后端开发", color: "#30d158" }),
    makeAgent({
      id: "agent-builder",
      name: "构建者",
      title: "发布工程",
      color: "#ff9f0a",
      bot: { larkProfile: "builder-bot", routeTo: "self_", groupId: null, ownerOpenId: null },
    }),
    makeAgent({ id: "agent-online", name: "值班助手", title: "运行值班", color: "#64d2ff" }),
    makeAgent({ id: "agent-archived", name: "旧助手", title: "已归档助手", color: "#75757d", archived: true }),
  ] as Bootstrap["agents"],
  groups: [
    makeGroup({
      id: "group-dev",
      name: "研发组",
      emoji: "🛠️",
      leadAgentId: "agent-assistant",
      description: "负责日常研发与发布。",
      rules: ["先读后写", "提交验证证据"],
    }),
    makeGroup({
      id: "group-mixed",
      name: "混合评测组",
      emoji: "🧪",
      leadAgentId: "agent-reviewer",
      description: "评测与回归。",
      rules: [],
    }),
    makeGroup({
      id: "group-running",
      name: "在线小组",
      emoji: "🚀",
      leadAgentId: "agent-online",
      description: "在线发布核对。",
      rules: [],
    }),
    makeGroup({
      id: "group-archived",
      name: "归档小组",
      emoji: "📦",
      leadAgentId: "agent-archived",
      description: "旧小组",
      archived: true,
      rules: [],
    }),
    makeGroup({
      id: "group-legacy",
      name: "历史项目组",
      emoji: "🗂️",
      leadAgentId: "agent-assistant",
      description: "已归档的历史项目组。",
      archived: true,
      rules: [],
    }),
  ] as Bootstrap["groups"],
  memberships: [
    { id: "mem-assistant-dev", agentId: "agent-assistant", groupId: "group-dev", role: "lead", duty: "拆解与验收", extraSkills: [] },
    { id: "mem-reviewer-dev", agentId: "agent-reviewer", groupId: "group-dev", role: "member", duty: "代码审查", extraSkills: ["review"] },
    { id: "mem-spare-dev", agentId: "agent-spare", groupId: "group-dev", role: "member", duty: "后端实现", extraSkills: [] },
    { id: "mem-reviewer-mixed", agentId: "agent-reviewer", groupId: "group-mixed", role: "lead", duty: "评测组长", extraSkills: [] },
    { id: "mem-spare-mixed", agentId: "agent-spare", groupId: "group-mixed", role: "member", duty: "评测执行", extraSkills: [] },
    { id: "mem-online-running", agentId: "agent-online", groupId: "group-running", role: "lead", duty: "值班", extraSkills: [] },
    { id: "mem-archived-group", agentId: "agent-archived", groupId: "group-archived", role: "lead", duty: "旧职责", extraSkills: [] },
    { id: "mem-assistant-legacy", agentId: "agent-assistant", groupId: "group-legacy", role: "lead", duty: "旧项目统筹", extraSkills: [] },
  ],
  router: {
    agentId: "agent-assistant",
    rules: [{ id: "rule-1", name: "研发规则", enabled: true, priority: 1, matchKind: "keyword", matchValue: "研发", groupId: "group-dev" }],
  },
  workspaces: [{
    id: "ws-repo",
    name: "Agenta 仓库",
    path: "/fixture/agenta",
    kind: "repo",
    gitRemote: "git@example.test:agenta.git",
    defaultBranch: "main",
    defaultGroupId: "group-dev",
    createdAt: at,
  }] as Bootstrap["workspaces"],
  projects: [{
    id: "project-personal",
    name: "个人待办",
    workspaceId: "ws-repo",
    defaultGroupId: "group-dev",
    defaultAgentId: "agent-assistant",
    defaultCheckoutMode: "worktree",
    archived: false,
    isDefault: true,
  }] as Bootstrap["projects"],
  todos: [
    makeTodo({
      id: "todo-ops",
      title: "发布前核对",
      status: "in_progress",
      priority: "high",
      quadrant: "urgent_important",
      groupId: "group-dev",
      assigneeAgentId: "agent-assistant",
      workspaceIds: ["ws-repo"],
    }),
    makeTodo({ id: "todo-eval", title: "评测待办", status: "ready", groupId: "group-mixed", assigneeAgentId: "agent-reviewer" }),
  ] as Bootstrap["todos"],
  sessions: [
    makeSession({
      id: "session-idle-agent",
      title: "助手历史对话",
      agentId: "agent-assistant",
      groupId: "group-dev",
      membershipId: "mem-assistant-dev",
      status: "waiting_input",
    }),
    makeSession({
      id: "session-idle-group",
      title: "历史评测对话",
      agentId: "agent-reviewer",
      groupId: "group-mixed",
      membershipId: "mem-reviewer-mixed",
      status: "interrupted",
    }),
    makeSession({
      id: "session-running-group",
      title: "运行中的发布核对",
      agentId: "agent-online",
      groupId: "group-running",
      membershipId: "mem-online-running",
      status: "running",
      turnId: "turn-running",
    }),
  ] as Bootstrap["sessions"],
  inbox: [],
  routines: [{
    id: "routine-1",
    title: "每日巡检",
    prompt: "检查",
    firstRunAt: at,
    timezone: "Asia/Shanghai",
    cadence: "daily",
    todoId: null,
    groupId: "group-dev",
    agentId: "agent-assistant",
    projectId: null,
    workspaceId: "ws-repo",
    enabled: true,
    nextRunAt: null,
    lastRunAt: null,
    lastTodoId: null,
    lastError: null,
    originSessionId: null,
    scheduledWhileCompletedAt: null,
  }] as Bootstrap["routines"],
  memories: [
    { id: "memory-group", scope: "group", scopeId: "group-dev", content: "组内记忆", createdAt: at, updatedAt: at },
    { id: "memory-mixed", scope: "group", scopeId: "group-mixed", content: "评测组记忆", createdAt: at, updatedAt: at },
    { id: "memory-agent", scope: "agent", scopeId: "agent-assistant", content: "助手记忆", createdAt: at, updatedAt: at },
  ] as Bootstrap["memories"],
  pendingActions: [],
  runtimes: [],
  machines: [],
  sources: [],
  appVersion: "test",
  home: "/fixture",
};

const workerBindings = new Set(["agent-assistant", "agent-builder", "agent-online"]);
const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
const unexpected: string[] = [];
let cloneSequence = 0;
let membershipSequence = 0;

const emptyImpact = (): RemovalImpact => ({
  runningSessions: [],
  idleSessions: [],
  activeTodos: [],
  leadingGroups: [],
  memberGroups: [],
  linkedProjects: [],
  linkedWorkspaces: [],
  linkedRoutinesCount: 0,
  linkedBotsCount: 0,
  memoriesCount: 0,
  hasBot: false,
  hasSpaceWorker: false,
  activeWorker: false,
  isDefaultGroup: false,
  isDefaultAgent: false,
  isRouterAgent: false,
});

function isBusy(session: Record<string, unknown>) {
  return ["starting", "running", "waiting_approval"].includes(String(session.status))
    || Boolean(session.turnId) || Boolean(session.pendingApproval);
}

function isActiveTodo(todo: Record<string, unknown>) {
  return todo.status !== "done" && todo.status !== "archived";
}

function groupImpact(groupId: string): RemovalImpact {
  const sessions = snapshot.sessions.filter((session) => session.groupId === groupId);
  return {
    ...emptyImpact(),
    runningSessions: clone(sessions.filter(isBusy)),
    idleSessions: clone(sessions.filter((session) => !isBusy(session) && session.status !== "archived")),
    activeTodos: clone(snapshot.todos.filter((todo) => todo.groupId === groupId && isActiveTodo(todo as unknown as Record<string, unknown>))),
    linkedProjects: clone((snapshot.projects ?? []).filter((project) => project.defaultGroupId === groupId)),
    linkedWorkspaces: clone(snapshot.workspaces.filter((workspace) => workspace.defaultGroupId === groupId)),
    linkedRoutinesCount: snapshot.routines.filter((routine) => routine.groupId === groupId).length,
    linkedBotsCount: snapshot.agents.filter((agent) => agent.bot?.groupId === groupId).length,
    memoriesCount: snapshot.memories.filter((memory) => memory.scope === "group" && memory.scopeId === groupId).length,
    isDefaultGroup: snapshot.settings.defaultGroupId === groupId,
  };
}

function agentImpact(agentId: string): RemovalImpact {
  const agent = snapshot.agents.find((entry) => entry.id === agentId);
  const sessions = snapshot.sessions.filter((session) => session.agentId === agentId);
  return {
    ...emptyImpact(),
    runningSessions: clone(sessions.filter(isBusy)),
    idleSessions: clone(sessions.filter((session) => !isBusy(session) && session.status !== "archived")),
    activeTodos: clone(snapshot.todos.filter((todo) => todo.assigneeAgentId === agentId && isActiveTodo(todo as unknown as Record<string, unknown>))),
    leadingGroups: clone(snapshot.groups.filter((group) => group.leadAgentId === agentId)),
    memberGroups: clone(snapshot.groups.filter((group) =>
      group.leadAgentId !== agentId && snapshot.memberships.some((membership) => membership.groupId === group.id && membership.agentId === agentId))),
    linkedProjects: clone((snapshot.projects ?? []).filter((project) => project.defaultAgentId === agentId)),
    linkedRoutinesCount: snapshot.routines.filter((routine) => routine.agentId === agentId).length,
    linkedBotsCount: agent?.bot ? 1 : 0,
    memoriesCount: snapshot.memories.filter((memory) => memory.scope === "agent" && memory.scopeId === agentId).length,
    hasBot: Boolean(agent?.bot),
    hasSpaceWorker: workerBindings.has(agentId),
    activeWorker: agentId === "agent-online",
    isDefaultAgent: snapshot.settings.defaultAgentId === agentId,
    isRouterAgent: snapshot.settings.routerAgentId === agentId || snapshot.router?.agentId === agentId,
  };
}

function applyHandover(groupId: string, newLeadId: string, removedAgentId?: string) {
  const group = snapshot.groups.find((entry) => entry.id === groupId);
  const nextAgent = snapshot.agents.find((entry) => entry.id === newLeadId);
  if (!group) throw new Error("小组不存在");
  if (!nextAgent || nextAgent.archived || newLeadId === removedAgentId) throw new Error("请选择其他未归档的 Agent 作为组长");
  let membership = snapshot.memberships.find((entry) => entry.groupId === groupId && entry.agentId === newLeadId);
  if (!membership) {
    membership = {
      id: `mem-added-${++membershipSequence}`,
      agentId: newLeadId,
      groupId,
      role: "lead",
      duty: "",
      extraSkills: [],
    };
    snapshot.memberships.push(membership);
  }
  for (const entry of snapshot.memberships) {
    if (entry.groupId !== groupId) continue;
    if (entry.agentId === newLeadId) {
      entry.role = "lead";
    } else if (entry.role === "lead") {
      entry.role = "member";
      if (!entry.duty.trim() || entry.duty === "组长：拆解、执行、验收") entry.duty = "成员";
    }
  }
  group.leadAgentId = newLeadId;
  group.updatedAt = now();
}

function archiveSnapshots(sessionId: string, agentId?: string, groupId?: string) {
  const session = snapshot.sessions.find((entry) => entry.id === sessionId);
  if (!session) return;
  const agent = snapshot.agents.find((entry) => entry.id === (agentId ?? session.agentId));
  if (agent) {
    session.agentNameSnapshot = agent.name;
    session.agentColorSnapshot = agent.color;
  }
  const group = snapshot.groups.find((entry) => entry.id === (groupId ?? session.groupId));
  if (group) session.groupNameSnapshot = group.name;
}

function clearDefaultsForAgent(agentId: string) {
  if (snapshot.settings.defaultAgentId === agentId) snapshot.settings.defaultAgentId = null;
  if (snapshot.settings.routerAgentId === agentId) snapshot.settings.routerAgentId = null;
  if (snapshot.router?.agentId === agentId) snapshot.router.agentId = "";
  for (const project of snapshot.projects ?? []) {
    if (project.defaultAgentId === agentId) project.defaultAgentId = null;
  }
}

function clearDefaultsForGroup(groupId: string) {
  if (snapshot.settings.defaultGroupId === groupId) snapshot.settings.defaultGroupId = null;
  for (const project of snapshot.projects ?? []) {
    if (project.defaultGroupId === groupId) project.defaultGroupId = null;
  }
  for (const workspace of snapshot.workspaces) {
    if (workspace.defaultGroupId === groupId) workspace.defaultGroupId = null;
  }
}

const fixture = {
  calls,
  snapshot,
  unexpected,
  hasWorkerBinding: (agentId: string) => workerBindings.has(agentId),
};
Object.assign(window, { lifecycleFixture: fixture });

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
    const { id, method, params = {} } = JSON.parse(message);
    const respond = (payload: object) => this.onmessage?.({ data: JSON.stringify({ jsonrpc: "2.0", id, ...payload }) });
    const reply = (result: unknown) => respond({ result });
    const reject = (error: string) => respond({ error: { code: -32000, message: error } });
    calls.push({ method, params });
    try {
      switch (method) {
        case "app.bootstrap": return reply(clone(snapshot));
        case "skills.list": return reply([]);
        case "runtime.update.status": return reply([]);
        case "delivery.due": return reply([]);
        case "app.storageStats": return reply({ sizeBytes: 1024, reclaimableBytes: 0, busy: false });
        case "space.list": return reply([]);
        case "spaceWorker.list": return reply([]);
        case "group.inspectRemoval": return reply(groupImpact(params.groupId as string));
        case "agent.inspectRemoval": return reply(agentImpact(params.agentId as string));
        case "group.setArchived": {
          const group = snapshot.groups.find((entry) => entry.id === params.groupId);
          if (!group) return reject("小组不存在");
          if (params.archived) {
            const impact = groupImpact(group.id);
            if (impact.runningSessions.length) return reject("存在正在运行或等待操作的会话，请先结束这些会话");
            if (impact.leadingGroups.length) return reject("unexpected group leading groups");
            for (const session of snapshot.sessions.filter((entry) => entry.groupId === group.id)) {
              archiveSnapshots(session.id, undefined, group.id);
            }
            clearDefaultsForGroup(group.id);
            if (snapshot.router) snapshot.router.rules = snapshot.router.rules.filter((rule) => rule.groupId !== group.id);
            group.archived = true;
          } else {
            group.archived = false;
          }
          group.updatedAt = now();
          return reply(clone(snapshot));
        }
        case "agent.setArchived": {
          const agent = snapshot.agents.find((entry) => entry.id === params.agentId);
          if (!agent) return reject("Agent 不存在");
          if (params.archived) {
            const impact = agentImpact(agent.id);
            if (impact.activeWorker) return reject("协作空间 Worker 正在执行任务，请先等待任务结束");
            if (impact.runningSessions.length) return reject("存在正在运行或等待操作的会话，请先结束这些会话");
            const replacements = (params.replacementLeadByGroup ?? {}) as Record<string, string>;
            for (const group of snapshot.groups.filter((entry) => entry.leadAgentId === agent.id && !entry.archived)) {
              const replacement = replacements[group.id];
              if (!replacement) return reject(`请先为「${group.name}」选择继任组长`);
              applyHandover(group.id, replacement, agent.id);
            }
            for (const session of snapshot.sessions.filter((entry) => entry.agentId === agent.id)) {
              archiveSnapshots(session.id, agent.id);
            }
            clearDefaultsForAgent(agent.id);
            agent.archived = true;
          } else {
            agent.archived = false;
          }
          agent.updatedAt = now();
          return reply(clone(snapshot));
        }
        case "group.delete": {
          const group = snapshot.groups.find((entry) => entry.id === params.groupId);
          if (!group) return reject("小组不存在");
          const impact = groupImpact(group.id);
          if (impact.runningSessions.length) return reject("存在正在运行或等待操作的会话，请先结束这些会话");
          if (impact.idleSessions.length && !params.archiveIdleSessions) return reject("请勾选归档静止会话后再删除");
          for (const session of snapshot.sessions.filter((entry) => entry.groupId === group.id)) {
            archiveSnapshots(session.id, undefined, group.id);
            session.groupId = null;
            session.membershipId = null;
            if (params.archiveIdleSessions && session.status !== "archived") {
              session.status = "archived";
              session.pendingApproval = null;
              session.turnId = null;
              session.updatedAt = now();
            }
          }
          snapshot.memberships = snapshot.memberships.filter((entry) => entry.groupId !== group.id);
          clearDefaultsForGroup(group.id);
          for (const todo of snapshot.todos) {
            if (todo.groupId === group.id) todo.groupId = null;
          }
          snapshot.routines = snapshot.routines.filter((routine) => routine.groupId !== group.id);
          snapshot.memories = snapshot.memories.filter((memory) => !(memory.scope === "group" && memory.scopeId === group.id));
          if (snapshot.router) snapshot.router.rules = snapshot.router.rules.filter((rule) => rule.groupId !== group.id);
          for (const agent of snapshot.agents) {
            if (agent.bot?.groupId === group.id) {
              agent.bot.groupId = null;
              if (agent.bot.routeTo === "group") agent.bot.routeTo = "self_";
              agent.updatedAt = now();
            }
          }
          snapshot.groups = snapshot.groups.filter((entry) => entry.id !== group.id);
          return reply(clone(snapshot));
        }
        case "agent.delete": {
          const agent = snapshot.agents.find((entry) => entry.id === params.agentId);
          if (!agent) return reject("Agent 不存在");
          const impact = agentImpact(agent.id);
          if (impact.activeWorker) return reject("协作空间 Worker 正在执行任务，请先等待任务结束");
          if (impact.runningSessions.length) return reject("存在正在运行或等待操作的会话，请先结束这些会话");
          if (impact.idleSessions.length && !params.archiveIdleSessions) return reject("请勾选归档静止会话后再删除");
          const replacements = (params.replacementLeadByGroup ?? {}) as Record<string, string>;
          for (const group of snapshot.groups.filter((entry) => entry.leadAgentId === agent.id)) {
            const replacement = replacements[group.id];
            if (!replacement) return reject(`请先为「${group.name}」选择继任组长`);
            applyHandover(group.id, replacement, agent.id);
          }
          for (const session of snapshot.sessions.filter((entry) => entry.agentId === agent.id)) {
            archiveSnapshots(session.id, agent.id);
            session.membershipId = null;
            if (params.archiveIdleSessions && session.status !== "archived") {
              session.status = "archived";
              session.pendingApproval = null;
              session.turnId = null;
              session.updatedAt = now();
            }
          }
          snapshot.memberships = snapshot.memberships.filter((entry) => entry.agentId !== agent.id);
          clearDefaultsForAgent(agent.id);
          for (const todo of snapshot.todos) {
            if (todo.assigneeAgentId === agent.id) todo.assigneeAgentId = null;
          }
          snapshot.routines = snapshot.routines.filter((routine) => routine.agentId !== agent.id);
          snapshot.memories = snapshot.memories.filter((memory) => !(memory.scope === "agent" && memory.scopeId === agent.id));
          workerBindings.delete(agent.id);
          snapshot.agents = snapshot.agents.filter((entry) => entry.id !== agent.id);
          return reply(clone(snapshot));
        }
        case "group.clone": {
          const group = snapshot.groups.find((entry) => entry.id === params.groupId);
          if (!group) return reject("小组不存在");
          const id = `group-clone-${++cloneSequence}`;
          const copy = {
            ...clone(group),
            id,
            name: (params.name as string | undefined) ?? `${group.name} 副本`,
            archived: false,
            createdAt: now(),
            updatedAt: now(),
          };
          snapshot.groups.push(copy);
          const memberships = snapshot.memberships
            .filter((entry) => entry.groupId === group.id)
            .map((entry) => ({
              ...clone(entry),
              id: `mem-${id}-${++membershipSequence}`,
              groupId: id,
            }));
          snapshot.memberships.push(...memberships);
          return reply(clone(copy));
        }
        case "agent.clone": {
          const agent = snapshot.agents.find((entry) => entry.id === params.agentId);
          if (!agent) return reject("Agent 不存在");
          const id = `agent-clone-${++cloneSequence}`;
          const copy = {
            ...clone(agent),
            id,
            name: (params.name as string | undefined) ?? `${agent.name} 副本`,
            archived: false,
            bot: null,
            createdAt: now(),
            updatedAt: now(),
          };
          snapshot.agents.push(copy);
          return reply(clone(copy));
        }
        case "group.addMember": {
          const group = snapshot.groups.find((entry) => entry.id === params.groupId);
          const agent = snapshot.agents.find((entry) => entry.id === params.agentId);
          if (!group) return reject("小组不存在");
          if (!agent || agent.archived) return reject("成员 Agent 不存在");
          let membership = snapshot.memberships.find((entry) => entry.groupId === group.id && entry.agentId === agent.id);
          if (!membership) {
            membership = {
              id: `mem-added-${++membershipSequence}`,
              agentId: agent.id,
              groupId: group.id,
              role: "member",
              duty: "",
              extraSkills: [],
            };
            snapshot.memberships.push(membership);
          }
          return reply(clone(membership));
        }
        case "group.removeMember": {
          const group = snapshot.groups.find((entry) => entry.id === params.groupId);
          if (!group) return reject("小组不存在");
          const membership = snapshot.memberships.find((entry) => entry.groupId === group.id && entry.agentId === params.agentId);
          if (!membership) return reject("成员关系不存在");
          if (membership.role === "lead" || group.leadAgentId === membership.agentId) {
            return reject("组长不能直接移出，请先更换组长");
          }
          snapshot.memberships = snapshot.memberships.filter((entry) => entry.id !== membership.id);
          return reply(clone(group));
        }
        case "group.setLead": {
          const group = snapshot.groups.find((entry) => entry.id === params.groupId);
          if (!group) return reject("小组不存在");
          applyHandover(group.id, params.agentId as string);
          return reply(clone(group));
        }
        case "membership.update": {
          const membership = snapshot.memberships.find((entry) => entry.id === params.membershipId);
          if (!membership) return reject("成员关系不存在");
          if (typeof params.duty === "string") membership.duty = params.duty;
          if (Array.isArray(params.extraSkills)) membership.extraSkills = params.extraSkills as string[];
          return reply(clone(membership));
        }
        case "session.events": {
          const session = snapshot.sessions.find((entry) => entry.id === params.sessionId);
          if (!session) return reject("会话不存在");
          return reply({ session: clone(session), events: [] });
        }
        case "session.queue":
          return reply({ messages: [], paused: false, sendingId: null, error: null });
        case "session.artifacts":
        case "todo.artifacts":
        case "runtime.conversationSkills":
        case "runtime.codexCommands":
        case "runtime.codexReviewBranches":
        case "workspace.conversationPullRequests":
        case "conversation.searchFiles":
          return reply([]);
        case "runtime.conversationCatalog":
          return reply({ status: "unsupported", options: [], commands: [] });
        case "session.getApprovalReviewer":
          return reply("user");
        case "session.runtimeActive":
          return reply(false);
        case "session.markRead":
          return reply(null);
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

createRoot(document.getElementById("root")!).render(<App />);
