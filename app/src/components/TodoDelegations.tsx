import { ArrowRightIcon } from "lucide-react";
import type { Group, PendingAction, Session, Todo } from "../protocol";
import { useApp } from "../state";
import { compareSessionsByRecency } from "../lib/conversationRecovery";
import { dateTime, followupLabel, relativeTime, sessionStatusLabel, todoStatusLabel, truncate } from "../lib/format";
import { t } from "../lib/i18n";
import { agentNameForId, agentOptionLabel, latestSessionAgentSnapshot, sessionAgentName, sessionAgentState } from "../lib/entityLifecycle";
import { approvalLabel, executionLabel, shortIdentity } from "../lib/teamRuntime";
import { assignmentLastActivityAt, isDelegation, recordedDelegation, teamAssignments, type DelegationProvenance, type WorkState } from "../lib/teamTasks";
import { compareTodoRequests, isChiefReviewActive, todoSessionFollowups } from "../lib/todoLifecycle";
import { assignmentSummary } from "../lib/todoPresentation";
import {
  CollaborationGraph, type CollaborationActivity, type CollaborationEdge, type CollaborationNode, type CollaborationTask,
} from "./CollaborationGraph";

type SessionActivity = { session: Session; activity: CollaborationActivity; lastActivityAt?: string };
type AgentNode = CollaborationNode & { tasks: CollaborationTask[] };
type TaskEdge = CollaborationEdge & { tasks: CollaborationTask[] };

function inferDelegation(
  child: Todo, linked: readonly Session[], parentSessions: readonly Session[], group?: Group,
): DelegationProvenance | undefined {
  if (!group) return;
  const createdAt = Date.parse(child.createdAt);
  const firstSession = linked.filter((session) => !session.assignment &&
    session.groupId === group.id && Date.parse(session.createdAt) >= createdAt)
    .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))[0];
  const targetAgentId = firstSession?.agentId ?? (linked.length === 0 ? child.assigneeAgentId : undefined);
  const sourceAgentId = group.leadAgentId;
  if (!targetAgentId || targetAgentId === sourceAgentId) return;

  const candidates = new Set(parentSessions.filter((session) => !session.assignment && session.groupId === group.id &&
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

function assignmentDisplay(
  session: Session, state?: WorkState, followupAt?: string,
): Pick<CollaborationActivity, "status" | "tone"> {
  switch (state) {
    case "adopted": return { status: t("已采纳"), tone: "completed" };
    case "cancelled": return { status: t(session.assignment?.takenOverByLead ? "已取消 · 组长接管" : "已取消") };
    case "approval": return { status: approvalLabel(session), tone: "waiting" };
    case "question": return { status: t("待回答"), tone: "waiting" };
    case "running": return { status: t(sessionStatusLabel[session.status]), tone: "running" };
    case "failed": return { status: t(sessionStatusLabel.failed), tone: "failed" };
    case "interrupted": return { status: t(sessionStatusLabel.interrupted), tone: "waiting" };
    case "idle":
    case "replied":
      if (followupAt) return { status: followupLabel(followupAt), tone: "followup" };
      return state === "replied" ? { status: t(session.lastTurnOutcome === "completed" ? "待采纳" : "已回复"), tone: "waiting" } : { status: t("空闲") };
    default: return { status: t(sessionStatusLabel[session.status]) };
  }
}

function adoptionSummary(entries: readonly SessionActivity[]) {
  const accepted = entries.filter(({ session }) => session.assignment?.acceptedAt).length;
  const cancelled = entries.filter(({ session }) => session.assignment?.cancelledAt && !session.assignment?.acceptedAt).length;
  return assignmentSummary(accepted, cancelled, entries.length);
}

export function TodoDelegations({ todo, sessions, onOpenTodo, onOpenConversation }: {
  todo: Todo;
  sessions: Session[];
  onOpenTodo?: (todo: Todo, sessionId?: string) => void;
  onOpenConversation: (session: Session) => void;
}) {
  const { bootstrap, eventsBySession } = useApp();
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
    const linked = (item.id === todo.id ? sessions : allSessions).filter((entry) => entry.todoId === item.id);
    return linked.sort((a, b) => {
      // Changing edge order resets the canvas viewport while members stream.
      if (a.assignment && b.assignment) return a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id);
      if (a.assignment || b.assignment) return a.assignment ? -1 : 1;
      return compareSessionsByRecency(a, b);
    });
  }

  const rootSessions = sessionsFor(root);
  if (!rootOwnerId && !root.groupId && !todo.parentId && !children.length && !rootSessions.length) {
    return <CollaborationGraph nodes={[]} edges={[]} />;
  }

  const origins = new Map<string, string>();
  const items = [root, ...children].map((item) => {
    const linked = item === root ? rootSessions : sessionsFor(item);
    for (const { assignment } of linked) {
      if (assignment) origins.set(assignment.sourceSessionId, assignment.sourceAgentId);
    }
    const group = groupsById.get(item.groupId ?? "");
    const source = item.source;
    const wasDelegated = isDelegation(item);
    const provenance = !wasDelegated ? undefined
      : source?.detail != null ? recordedDelegation(item)
      : item.parentId === root.id ? inferDelegation(item, linked, rootSessions, group) : undefined;
    if (provenance?.sourceSessionId) origins.set(provenance.sourceSessionId, provenance.sourceAgentId);
    if (provenance?.targetSessionId) origins.set(provenance.targetSessionId, provenance.targetAgentId);
    const ownerId = item.assigneeAgentId ?? (item === root ? rootOwnerId : undefined);
    return { item, linked, ownerId, wasDelegated, provenance };
  });
  const inferredDetail = t("根据父 Todo 的组长会话推断");
  const inferredNote = t("包含推断的委派");
  const unknownDetail = t("无法确认委派双方");

  function visibleActivities(entries: readonly SessionActivity[]) {
    // Each assignment has its own result. Only collapse ordinary conversations.
    const ordinary = entries.filter(({ session }) => !session.assignment);
    // A newer idle conversation can coexist with an earlier one that's still doing the work.
    const current = ordinary.filter(({ activity, session }) =>
      activity.tone === "running" || activity.tone === "waiting" || activity.tone === "followup" ||
      (session.unread && session.status !== "archived"));
    const latest = ordinary.find(({ session }) => session.status !== "archived") ?? ordinary[0];
    const visible = new Set(current.length ? current : latest ? [latest] : []);
    return entries.filter((entry) => {
      const origin = origins.get(entry.session.id);
      return entry.session.assignment || visible.has(entry) || (origin !== undefined && origin === entry.session.agentId);
    }).map(({ activity }) => activity);
  }

  function describeTask(item: Todo, linked: readonly Session[], ownerId?: string, provenanceNote?: string) {
    const actions = pendingActions.filter((action) => action.todoId === item.id);
    const pending = actions.filter((action) => action.status === "pending").sort(compareTodoRequests);
    const memberIds = new Set(linked.filter((session) => session.assignment).map((session) => session.id));
    const decision = pending.find((action) => !memberIds.has(action.sessionId));
    const runtimeApproval = linked.some((session) => !session.assignment && session.status !== "archived" && session.pendingApproval);
    const status = item.status === "done" || item.status === "archived" ? undefined
      : runtimeApproval ? t("待审批") : pendingStatus(decision);
    const rounds = actions.filter((action) => action.action.kind === "todoComplete" && !memberIds.has(action.sessionId)).length;
    const progress = item.status === "done" ? 100 : item.progressReport?.percent ?? item.progress;
    const meta = [
      item.status === "done" && item.completionUnread ? t("新完成") : undefined,
      progress > 0 ? `${progress}%` : undefined,
      rounds ? t("验收提交 {0} 轮", rounds) : undefined,
      provenanceNote,
    ]
      .filter((value): value is string => value !== undefined);
    const followups = todoSessionFollowups(item, linked, routines);
    const membersBySession = new Map(teamAssignments(item, linked, actions, followups, eventsBySession)
      .map((entry) => [entry.session.id, entry]));
    const entries = linked.map((session): SessionActivity => {
      const action = item.id === todo.id ? { label: t("查看对话"), onOpen: () => onOpenConversation(session) }
        : onOpenTodo ? { label: t("查看对话"), onOpen: () => onOpenTodo(item, session.id) } : undefined;
      const followupAt = followups.get(session.id);
      const actor = session.agentId !== ownerId ? sessionAgentState(session, agents).label : undefined;
      const { assignment } = session;
      if (assignment) {
        const { progress, note, cancelledAt, cancelReason, takenOverByLead } = assignment;
        const summary = cancelledAt
          ? [takenOverByLead ? t("组长已接管") : undefined, cancelReason?.trim()].filter(Boolean).join(" · ")
          : note?.trim() || progress?.summary.trim();
        const title = [actor, assignment.title, executionLabel(session, bootstrap?.runtimes), progress && `${progress.percent}%`, summary && truncate(summary, 100)]
          .filter(Boolean).join(" · ");
        const member = membersBySession.get(session.id);
        const state = assignmentDisplay(session, member?.state, member?.followupAt);
        const lastActivityAt = member ? member.lastActivityAt : assignmentLastActivityAt(session, actions);
        return { session, lastActivityAt, activity: {
          id: session.id, title, action, ...state,
          status: session.unread && session.status !== "archived" && !cancelledAt ? t("{0} · 有新结果", state.status) : state.status,
        } };
      }
      const sessionStatus = session.pendingApproval ? "waiting_approval" : session.status;
      const waitingQuestion = sessionStatus !== "archived" && pending.some((action) =>
        action.sessionId === session.id && action.action.kind === "askUser");
      const status = sessionStatus === "waiting_approval" ? (session.pendingApproval ? approvalLabel(session) : t(sessionStatusLabel.waiting_approval))
        : waitingQuestion ? t("待回答")
        : followupAt ? followupLabel(followupAt)
        : t(sessionStatus === "waiting_input" ? "空闲" : sessionStatusLabel[sessionStatus]);
      const tone = sessionStatus === "waiting_approval" || waitingQuestion ? "waiting"
        : sessionStatus === "starting" || sessionStatus === "running" ? "running"
        : followupAt ? "followup"
        : sessionStatus === "failed" ? "failed"
        : sessionStatus === "completed" ? "completed" : undefined;
      const title = session.title.trim();
      const activity: CollaborationActivity = {
        id: session.id,
        title: [actor, title && title !== item.title ? title : t("会话"), executionLabel(session, bootstrap?.runtimes)].filter(Boolean).join(" · "),
        status: session.unread && sessionStatus !== "archived" ? t("{0} · 有新结果", status) : status,
        tone,
        action,
      };
      return { session, activity };
    });
    if (!entries.length) meta.push(t("暂无可用会话"));
    const task: CollaborationTask = {
      id: item.id,
      title: item.title,
      status: status ?? t(todoStatusLabel[item.status]),
      tone: item.status === "done" ? "completed"
        : !runtimeApproval && decision && isChiefReviewActive(decision) ? "running"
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
  const assignments: SessionActivity[] = [];

  function agentNode(agentId: string) {
    const existing = agentNodes.get(agentId);
    if (existing) return existing;
    const agent = agentsById.get(agentId);
    const snapshot = latestSessionAgentSnapshot(agentId, allSessions);
    const role = agentId === rootGroup?.leadAgentId ? t("组长")
      : agentId === rootOwnerId ? t("负责人")
      : rootMembers.has(agentId) ? t("成员") : undefined;
    const node: AgentNode = {
      id: `agent:${agentId}`,
      name: agent ? agentOptionLabel(agent) : agentNameForId(agentId, agents, snapshot.name) ?? `Agent · ${agentId}`,
      kind: "agent", role, color: agent?.color ?? snapshot.color, tasks: [],
    };
    agentNodes.set(agentId, node);
    return node;
  }

  function delegationEdge(sourceAgentId: string, targetAgentId: string) {
    const source = agentNode(sourceAgentId).id;
    const target = agentNode(targetAgentId).id;
    const id = JSON.stringify(["delegation", source, target]);
    const edge: TaskEdge = edges.get(id) ?? { id, source, target, kind: "delegation", tasks: [] };
    edges.set(id, edge);
    return edge;
  }

  // The canvas counts tasks on each node and edge. Group all of a member's
  // assignments for the same Todo, retaining a separate link per session.
  function participantTask(task: CollaborationTask, entries: SessionActivity[]) {
    const activities = visibleActivities(entries);
    const assigned = entries.filter(({ session }) => session.assignment);
    if (!assigned.length) return { ...task, activities };
    const single = assigned.length === 1 ? assigned[0].activity : undefined;
    return {
      id: task.id, title: task.title, current: task.current, activities,
      status: single?.status ?? adoptionSummary(assigned),
      tone: single?.tone,
      onOpen: single?.action?.onOpen,
    };
  }

  let running = 0;
  for (const { item, linked, ownerId, wasDelegated, provenance } of items) {
    const provenanceNote = provenance?.inferred ? inferredDetail : wasDelegated && !provenance ? unknownDetail : undefined;
    const { task, entries } = describeTask(item, linked, provenance?.targetAgentId ?? ownerId, provenanceNote);
    running += task.activities?.filter((activity) => activity.tone === "running").length ?? 0;

    const byAgent = new Map<string, SessionActivity[]>();
    const byDelegation = new Map<TaskEdge, SessionActivity[]>();
    if (ownerId) byAgent.set(ownerId, []);
    if (provenance) byAgent.set(provenance.targetAgentId, []);
    for (const entry of entries) {
      const id = entry.session.agentId;
      if (!id) continue;
      const agentEntries = byAgent.get(id);
      if (agentEntries) agentEntries.push(entry);
      else byAgent.set(id, [entry]);
      const { assignment } = entry.session;
      if (!assignment) continue;
      assignments.push(entry);
      if (!assignment.sourceAgentId || assignment.sourceAgentId === id) continue;
      const edge = delegationEdge(assignment.sourceAgentId, id);
      const delegated = byDelegation.get(edge);
      if (delegated) delegated.push(entry);
      else byDelegation.set(edge, [entry]);
    }
    for (const [id, agentEntries] of byAgent) {
      const node = agentNode(id);
      const assigned = agentEntries.filter(({ session }) => session.assignment);
      if (assigned.length) {
        node.role = [node.role ?? t("成员"), assigned.length === 1 ? assigned[0].session.assignment?.title
          : t("{0} 项分工", assigned.length)].join(" · ");
      }
      node.tasks.push(participantTask(task, agentEntries));
    }
    for (const [edge, delegated] of byDelegation) {
      edge.tasks.push(participantTask(task, delegated));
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
      const edge = delegationEdge(provenance.sourceAgentId, provenance.targetAgentId);
      if (!byDelegation.has(edge)) edge.tasks.push(task);
      if (provenance.inferred) edge.note = inferredNote;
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
        assignments.length > 0 ? adoptionSummary(assignments) : undefined,
        children.length > 0 ? t("{0}/{1} 已完成", completed, children.length) : undefined,
        !assignments.length && !items.some(({ wasDelegated }) => wasDelegated) ? t("暂无委派") : undefined,
      ].filter(Boolean).join(" · ")}
      tools={assignments.length > 0 && (
        <div className="collaboration-assignment-links">
          {assignments.map(({ session, activity, lastActivityAt }) => {
            if (!activity.action) return null;
            const name = sessionAgentName(session, agents);
            const label = `${name} · ${session.assignment?.title}`;
            const execution = executionLabel(session, bootstrap.runtimes);
            const suffix = shortIdentity(session.id, assignments.map((entry) => entry.session.id));
            const progress = session.assignment?.progress;
            const cancelled = session.assignment?.cancelledAt;
            const cancelReason = session.assignment?.cancelReason?.trim();
            const progressLabel = cancelled
              ? [session.assignment?.takenOverByLead ? t("组长已接管") : undefined, cancelReason].filter(Boolean).join(" · ") || t("已取消")
              : progress
                ? [`${progress.percent}%`, progress.summary.trim()].filter(Boolean).join(" · ")
                : t("未上报进展");
            const activityLabel = lastActivityAt ? t("最近活动 · {0}", dateTime(lastActivityAt)) : t("暂无活动记录");
            const description = [activity.action.label, label, activity.status, progressLabel, activityLabel, execution, session.id].join(" · ");
            return (
              <button type="button" key={session.id} data-session-id={session.id}
                aria-label={description} data-tooltip={description} onClick={activity.action.onOpen}>
                <span>{label}</span>
                <span className="collaboration-status" data-tone={activity.tone}>{activity.status}</span>
                <ArrowRightIcon aria-hidden="true" />
                <span className="collaboration-assignment-runtime">{execution} · #{suffix}</span>
                <span className="collaboration-assignment-progress">{progressLabel}</span>
                {lastActivityAt
                  ? <time dateTime={lastActivityAt} data-tooltip={activityLabel}>{t("最近活动 · {0}", relativeTime(lastActivityAt))}</time>
                  : <span className="collaboration-assignment-time">{activityLabel}</span>}
              </button>
            );
          })}
        </div>
      )}
    />
  );
}
