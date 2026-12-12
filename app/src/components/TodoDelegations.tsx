import type { PendingAction, Session, Todo } from "../protocol";
import { useApp } from "../state";
import { sessionStatusLabel, todoStatusLabel } from "../lib/format";
import { t } from "../lib/i18n";
import { compareTodoRequests, isChiefReviewActive } from "../lib/todoLifecycle";
import { CollaborationGraph, type CollaborationActivity, type CollaborationTask } from "./CollaborationGraph";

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

  const { todos, groups, agents, sessions: allSessions, pendingActions = [] } = bootstrap;
  const parent = todos.find((item) => item.id === todo.parentId);
  const root = parent ?? todo;
  const children = todos.filter((item) => item.parentId === root.id);
  const group = groups.find((entry) => entry.id === root.groupId);
  if (!parent && children.length === 0 && (!group || !sessions.length)) return null;

  function sessionsFor(item: Todo) {
    const linked = item.id === todo.id ? sessions : allSessions.filter((entry) => entry.todoId === item.id);
    return [...linked].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  function taskNode(item: Todo, participantId?: string): CollaborationTask {
    const actions = pendingActions.filter((action) => action.todoId === item.id);
    const linked = sessionsFor(item);
    const pending = actions.filter((action) => action.status === "pending").sort(compareTodoRequests);
    const runtimeApproval = linked.some((session) => session.status !== "archived" && session.pendingApproval);
    const status = item.status === "done" || item.status === "archived" ? undefined
      : runtimeApproval ? t("待审批") : pendingStatus(pending[0]);
    const rounds = actions.filter((action) => action.action.kind === "todoComplete").length;
    const progress = item.status === "done" ? 100 : item.progressReport?.percent ?? item.progress;
    const meta = [progress > 0 ? `${progress}%` : undefined, rounds ? t("验收提交 {0} 轮", rounds) : undefined]
      .filter((value): value is string => value !== undefined);
    const activities = linked.map((session): CollaborationActivity => {
      const sessionStatus = session.pendingApproval ? "waiting_approval" : session.status;
      const waitingQuestion = sessionStatus !== "archived" && pending.some((action) =>
        action.sessionId === session.id && action.action.kind === "askUser");
      const status = sessionStatus === "waiting_approval" ? t(sessionStatusLabel.waiting_approval)
        : waitingQuestion ? t("待回答")
        : t(sessionStatus === "waiting_input" ? "空闲" : sessionStatusLabel[sessionStatus]);
      const tone = sessionStatus === "waiting_approval" || waitingQuestion ? "waiting"
        : sessionStatus === "starting" || sessionStatus === "running" ? "running"
        : sessionStatus === "failed" ? "failed" : undefined;
      const title = session.title.trim();
      const actor = session.agentId !== participantId ? agents.find((agent) => agent.id === session.agentId)?.name : undefined;
      return {
        id: session.id,
        title: [actor, title && title !== item.title ? title : t("会话")].filter(Boolean).join(" · "),
        status,
        tone,
        action: item.id === todo.id ? { label: t("查看对话"), onOpen: () => onOpenConversation(session) }
          : onOpenTodo ? { label: t("查看对话"), onOpen: () => onOpenTodo(item, session.id) } : undefined,
      };
    });
    // A second, newer conversation can be idle while an earlier one is still doing the work.
    const live = activities.filter((activity) => activity.tone === "running" || activity.tone === "waiting");
    const latest = activities[linked.findIndex((session) => session.status !== "archived")] ?? activities[0];
    if (!latest) meta.push(t("暂无可用会话"));
    return {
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
      activities: live.length > 0 ? live : latest ? [latest] : [],
    };
  }

  const leadId = group?.leadAgentId ?? root.assigneeAgentId ?? sessionsFor(root)[0]?.agentId;
  const lead = agents.find((agent) => agent.id === leadId);
  const mainTask = taskNode(root, leadId);
  const assignments = new Map<string | undefined, CollaborationTask[]>();
  for (const item of children) {
    const agentId = item.assigneeAgentId ?? sessionsFor(item)[0]?.agentId;
    const node = taskNode(item, agentId);
    const tasks = assignments.get(agentId);
    if (tasks) tasks.push(node);
    else assignments.set(agentId, [node]);
  }
  const branches = [...assignments].map(([agentId, tasks]) => {
    const agent = agents.find((entry) => entry.id === agentId);
    return {
      id: agentId ?? "unassigned",
      name: agent?.name ?? t("未分配"),
      role: agent ? t("成员") : undefined,
      color: agent?.color,
      tasks,
    };
  });
  const running = [mainTask, ...branches.flatMap((member) => member.tasks)]
    .flatMap((item) => item.activities ?? []).filter((activity) => activity.tone === "running").length;
  const completed = children.filter((item) => item.status === "done").length;
  return (
    <CollaborationGraph
      root={{ id: root.id, name: lead?.name ?? t("未分配"), role: group?.leadAgentId ? t("组长") : t("负责人"),
        color: lead?.color, tasks: [mainTask] }}
      branches={branches}
      summary={[
        running > 0 ? t("{0} 个会话运行中", running) : undefined,
        children.length > 0 ? t("{0}/{1} 已完成", completed, children.length) : undefined,
      ].filter(Boolean).join(" · ")}
    />
  );
}
