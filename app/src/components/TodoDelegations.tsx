import type { Group, PendingAction, Session, Todo } from "../protocol";
import { useApp } from "../state";
import { followupLabel, sessionStatusLabel, todoStatusLabel } from "../lib/format";
import { t } from "../lib/i18n";
import { compareTodoRequests, isChiefReviewActive, todoSessionFollowups } from "../lib/todoLifecycle";
import {
  CollaborationGraph, type CollaborationActivity, type CollaborationEdge, type CollaborationNode, type CollaborationTask,
} from "./CollaborationGraph";

type DelegationProvenance = {
  sourceAgentId: string;
  targetAgentId: string;
  sourceSessionId?: string;
  inferred?: true;
};

type SessionActivity = { session: Session; activity: CollaborationActivity };
type AgentNode = CollaborationNode & { tasks: CollaborationTask[] };
type TaskEdge = CollaborationEdge & { tasks: CollaborationTask[] };

function recordedDelegation(detail: string): DelegationProvenance | undefined {
  try {
    const data: unknown = JSON.parse(detail);
    if (!data || typeof data !== "object") return;
    const { sourceAgentId, sourceSessionId, targetAgentId } = data as Record<string, unknown>;
    if (typeof sourceAgentId === "string" && sourceAgentId.trim() &&
        typeof sourceSessionId === "string" && sourceSessionId.trim() &&
        typeof targetAgentId === "string" && targetAgentId.trim() && sourceAgentId !== targetAgentId) {
      return { sourceAgentId, sourceSessionId, targetAgentId };
    }
  } catch {
    // An unreadable record leaves the delegation's participants unknown.
  }
}

function inferDelegation(
  child: Todo, linked: readonly Session[], parentSessions: readonly Session[], group?: Group,
): DelegationProvenance | undefined {
  if (!group) return;
  const createdAt = Date.parse(child.createdAt);
  const firstSession = linked.filter((session) => session.groupId === group.id && Date.parse(session.createdAt) >= createdAt)
    .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))[0];
  const targetAgentId = firstSession?.agentId ?? (linked.length === 0 ? child.assigneeAgentId : undefined);
  const sourceAgentId = group.leadAgentId;
  if (!targetAgentId || targetAgentId === sourceAgentId) return;

  const candidates = new Set(parentSessions.filter((session) => session.groupId === group.id &&
    session.agentId !== targetAgentId && Date.parse(session.createdAt) <= createdAt).map((session) => session.agentId));
  if (!candidates.has(sourceAgentId)) return;
  // A later group edit can have changed the lead. Other eligible actors make the old sender ambiguous.
  if (candidates.size > 1 && !(Date.parse(group.updatedAt) <= createdAt)) return;
  return { sourceAgentId, targetAgentId, inferred: true };
}

function pendingStatus(request?: PendingAction) {
  if (!request) return;
  if (request.action.kind === "askUser") return t("待回答");
  if (request.action.kind !== "todoComplete") return t("待审批");
  if (!isChiefReviewActive(request)) return t("待验收");
  return t(request.chiefReview?.status === "pending" ? "等待总管初审" : "总管初审中");
}

export function TodoDelegations({ todo, sessions, onOpenTodo, onOpenConversation }: {
  todo: Todo;
  sessions: Session[];
  onOpenTodo?: (todo: Todo, sessionId?: string) => void;
  onOpenConversation: (session: Session) => void;
}) {
  const { bootstrap } = useApp();
  if (!bootstrap) return null;

  const { todos, groups, agents, memberships = [], sessions: allSessions, pendingActions = [], routines = [] } = bootstrap;
  const parent = todos.find((item) => item.id === todo.parentId);
  const root = parent ?? todo;
  const children = todos.filter((item) => item.parentId === root.id);
  const groupsById = new Map(groups.map((group) => [group.id, group]));
  const agentsById = new Map(agents.map((agent) => [agent.id, agent]));
  const rootGroup = groupsById.get(root.groupId ?? "");
  const rootMembers = new Set(memberships.filter((member) => member.groupId === rootGroup?.id).map((member) => member.agentId));
  const rootOwnerId = root.assigneeAgentId ?? rootGroup?.leadAgentId;

  function sessionsFor(item: Todo) {
    const linked = item.id === todo.id ? sessions : allSessions.filter((entry) => entry.todoId === item.id);
    return [...linked].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  const rootSessions = sessionsFor(root);
  if (!rootOwnerId && !root.groupId && !todo.parentId && !children.length && !rootSessions.length) {
    return <CollaborationGraph nodes={[]} edges={[]} />;
  }

  const origins = new Map<string, string>();
  const items = [root, ...children].map((item) => {
    const linked = item === root ? rootSessions : sessionsFor(item);
    const group = groupsById.get(item.groupId ?? "");
    const source = item.source;
    const wasDelegated = Boolean(item.parentId && source?.kind === "agent" &&
      source.externalId === item.parentId && source.label.startsWith("委派自"));
    const provenance = !wasDelegated ? undefined
      : source?.detail != null ? recordedDelegation(source.detail)
      : item.parentId === root.id ? inferDelegation(item, linked, rootSessions, group) : undefined;
    if (provenance?.sourceSessionId) origins.set(provenance.sourceSessionId, provenance.sourceAgentId);
    const ownerId = item.assigneeAgentId ?? (item === root ? rootOwnerId : undefined);
    return { item, linked, ownerId, wasDelegated, provenance };
  });
  const inferredDetail = t("根据父 Todo 的组长会话推断");
  const inferredNote = t("包含推断的委派");
  const unknownDetail = t("无法确认委派双方");

  function visibleActivities(entries: readonly SessionActivity[]) {
    // A newer idle conversation can coexist with an earlier one that's still doing the work.
    const current = entries.filter(({ activity, session }) =>
      activity.tone === "running" || activity.tone === "waiting" || activity.tone === "followup" ||
      (session.unread && session.status !== "archived"));
    const latest = entries.find(({ session }) => session.status !== "archived") ?? entries[0];
    const visible = new Set(current.length ? current : latest ? [latest] : []);
    return entries.filter((entry) => {
      const origin = origins.get(entry.session.id);
      return visible.has(entry) || (origin !== undefined && origin === entry.session.agentId);
    }).map(({ activity }) => activity);
  }

  function describeTask(item: Todo, linked: readonly Session[], ownerId?: string, provenanceNote?: string) {
    const actions = pendingActions.filter((action) => action.todoId === item.id);
    const pending = actions.filter((action) => action.status === "pending").sort(compareTodoRequests);
    const runtimeApproval = linked.some((session) => session.status !== "archived" && session.pendingApproval);
    const status = item.status === "done" || item.status === "archived" ? undefined
      : runtimeApproval ? t("待审批") : pendingStatus(pending[0]);
    const rounds = actions.filter((action) => action.action.kind === "todoComplete").length;
    const progress = item.status === "done" ? 100 : item.progressReport?.percent ?? item.progress;
    const meta = [
      item.status === "done" && item.completionUnread ? t("新完成") : undefined,
      progress > 0 ? `${progress}%` : undefined,
      rounds ? t("验收提交 {0} 轮", rounds) : undefined,
      provenanceNote,
    ]
      .filter((value): value is string => value !== undefined);
    const followups = todoSessionFollowups(item, linked, routines);
    const entries = linked.map((session): SessionActivity => {
      const sessionStatus = session.pendingApproval ? "waiting_approval" : session.status;
      const waitingQuestion = sessionStatus !== "archived" && pending.some((action) =>
        action.sessionId === session.id && action.action.kind === "askUser");
      const followupAt = followups.get(session.id);
      const status = sessionStatus === "waiting_approval" ? t(sessionStatusLabel.waiting_approval)
        : waitingQuestion ? t("待回答")
        : followupAt ? followupLabel(followupAt)
        : t(sessionStatus === "waiting_input" ? "空闲" : sessionStatusLabel[sessionStatus]);
      const tone = sessionStatus === "waiting_approval" || waitingQuestion ? "waiting"
        : sessionStatus === "starting" || sessionStatus === "running" ? "running"
        : followupAt ? "followup"
        : sessionStatus === "failed" ? "failed"
        : sessionStatus === "completed" ? "completed" : undefined;
      const title = session.title.trim();
      const actor = session.agentId !== ownerId ? agentsById.get(session.agentId)?.name : undefined;
      const activity: CollaborationActivity = {
        id: session.id,
        title: [actor, title && title !== item.title ? title : t("会话")].filter(Boolean).join(" · "),
        status: session.unread && sessionStatus !== "archived" ? t("{0} · 有新结果", status) : status,
        tone,
        action: item.id === todo.id ? { label: t("查看对话"), onOpen: () => onOpenConversation(session) }
          : onOpenTodo ? { label: t("查看对话"), onOpen: () => onOpenTodo(item, session.id) } : undefined,
      };
      return { session, activity };
    });
    if (!entries.length) meta.push(t("暂无可用会话"));
    const task: CollaborationTask = {
      id: item.id,
      title: item.title,
      status: status ?? t(todoStatusLabel[item.status]),
      tone: item.status === "done" ? "completed"
        : !runtimeApproval && pending[0] && isChiefReviewActive(pending[0]) ? "running"
        : status || item.status === "needs_me" || item.status === "blocked" ? "waiting" : undefined,
      meta,
      summary: item.progressReport?.summary,
      current: item.id === todo.id,
      onOpen: item.id !== todo.id && onOpenTodo ? () => onOpenTodo(item) : undefined,
      activities: visibleActivities(entries),
    };
    return { task, entries };
  }

  const agentNodes = new Map<string, AgentNode>();
  const taskNodes: CollaborationNode[] = [];
  const edges = new Map<string, TaskEdge>();

  function agentNode(agentId: string) {
    const existing = agentNodes.get(agentId);
    if (existing) return existing;
    const agent = agentsById.get(agentId);
    const role = agentId === rootGroup?.leadAgentId ? t("组长")
      : agentId === rootOwnerId ? t("负责人")
      : rootMembers.has(agentId) ? t("成员") : undefined;
    const node: AgentNode = {
      id: `agent:${agentId}`, name: agent?.name ?? `Agent · ${agentId}`, kind: "agent", role, color: agent?.color, tasks: [],
    };
    agentNodes.set(agentId, node);
    return node;
  }

  let running = 0;
  for (const { item, linked, ownerId, wasDelegated, provenance } of items) {
    const provenanceNote = provenance?.inferred ? inferredDetail : wasDelegated && !provenance ? unknownDetail : undefined;
    const { task, entries } = describeTask(item, linked, provenance?.targetAgentId ?? ownerId, provenanceNote);
    running += task.activities?.filter((activity) => activity.tone === "running").length ?? 0;

    const byAgent = new Map<string, SessionActivity[]>();
    if (ownerId) byAgent.set(ownerId, []);
    if (provenance) byAgent.set(provenance.targetAgentId, []);
    for (const entry of entries) {
      const id = entry.session.agentId;
      if (!id) continue;
      const agentEntries = byAgent.get(id);
      if (agentEntries) agentEntries.push(entry);
      else byAgent.set(id, [entry]);
    }
    for (const [id, agentEntries] of byAgent) {
      agentNode(id).tasks.push({ ...task, activities: visibleActivities(agentEntries) });
    }

    if (item === root || !provenance || (ownerId && ownerId !== provenance.targetAgentId)) {
      const source = `todo:${item.id}`;
      taskNodes.push({ id: source, name: item.title, kind: "task", tasks: [task] });
      if (ownerId) {
        const target = agentNode(ownerId).id;
        const id = JSON.stringify(["assignment", source, target]);
        edges.set(id, { id, source, target, kind: "assignment", tasks: [{ ...task, activities: [] }] });
      }
    }
    if (provenance) {
      const source = agentNode(provenance.sourceAgentId).id;
      const target = agentNode(provenance.targetAgentId).id;
      const id = JSON.stringify(["delegation", source, target]);
      const edge: TaskEdge = edges.get(id) ?? { id, source, target, kind: "delegation", tasks: [] };
      edge.tasks.push(task);
      if (provenance.inferred) edge.note = inferredNote;
      edges.set(id, edge);
    }
  }
  const completed = children.filter((item) => item.status === "done").length;
  return (
    <CollaborationGraph
      nodes={[...taskNodes, ...agentNodes.values()]}
      edges={[...edges.values()]}
      scopeId={todo.id}
      summary={[
        running > 0 ? t("{0} 个会话运行中", running) : undefined,
        children.length > 0 ? t("{0}/{1} 已完成", completed, children.length) : undefined,
        !items.some(({ wasDelegated }) => wasDelegated) ? t("暂无委派") : undefined,
      ].filter(Boolean).join(" · ")}
    />
  );
}
