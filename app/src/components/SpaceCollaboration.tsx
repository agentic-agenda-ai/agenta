import type { ReactNode } from "react";
import { t } from "../lib/i18n";
import type { SpaceRun, SpaceSnapshot, SpaceTodo } from "../protocol";
import {
  CollaborationGraph, type CollaborationActivity, type CollaborationEdge, type CollaborationNode, type CollaborationTask,
} from "./CollaborationGraph";

export const spaceTodoStages = { open: "待开始", in_progress: "进行中", in_review: "待验收", done: "已完成" } as const;
export const spaceRunStages = { queued: "排队中", running: "运行中", in_review: "待验收", failed: "执行失败" } as const;

const todoTones = { open: "waiting", in_progress: undefined, in_review: "waiting", done: "completed" } as const;

type ActorNode = CollaborationNode & { tasks: CollaborationTask[] };
type TaskEdge = CollaborationEdge & { tasks: CollaborationTask[] };

function inFlight(run: SpaceRun) {
  return run.status === "queued" || run.status === "running";
}

function runState(run: SpaceRun, todo: SpaceTodo): Pick<CollaborationActivity, "status" | "tone"> {
  if (inFlight(run) && run.todoVersion !== todo.version) {
    return { status: t(typeof run.todoVersion === "number" ? "旧版本执行" : "执行记录") };
  }
  if (run.status === "running" && run.awaitingStart) return { status: t("待接单"), tone: "waiting" };
  if (run.status === "in_review") return { status: t("已提交验收"), tone: "completed" };
  const tone = run.status === "queued" ? "waiting" : run.status === "running" ? "running" : "failed";
  return { status: t(spaceRunStages[run.status]), tone };
}

function addActivity<K>(groups: Map<K, CollaborationActivity[]>, key: K, activity: CollaborationActivity) {
  const activities = groups.get(key);
  if (activities) activities.push(activity);
  else groups.set(key, [activity]);
}

export function SpaceCollaboration({ space, todo, children, onOpenTodo, onOpenRun, tools }: {
  space: SpaceSnapshot;
  todo: SpaceTodo;
  children: readonly SpaceTodo[];
  onOpenTodo?: (todoId: string) => void;
  onOpenRun?: (todoId: string, runId: string) => void;
  tools?: ReactNode;
}) {
  const members = new Map(space.members.map((member) => [member.id, member]));
  const agents = new Map(space.agents.map((agent) => [agent.id, agent]));
  const todos = [todo, ...children];
  const assignees = new Set(todos.map(({ assigneeId }) => assigneeId));
  const taskNodes: CollaborationNode[] = [];
  const actorNodes = new Map<string, ActorNode>();
  const edges = new Map<string, TaskEdge>();

  function actorNode(kind: "agent" | "member", id: string) {
    const nodeId = `${kind}:${id}`;
    const existing = actorNodes.get(nodeId);
    if (existing) return existing;
    const agent = kind === "agent" ? agents.get(id) : undefined;
    const member = kind === "member" ? members.get(id) : undefined;
    const provider = agent && members.get(agent.memberId);
    const memberRole = t(assignees.has(id) ? "负责人" : "成员");
    const node: ActorNode = {
      id: nodeId,
      kind,
      name: agent?.name ?? member?.name ?? `${kind === "agent" ? "Agent" : t("成员")} · ${id}`,
      role: kind === "agent" ? provider && t("由 {0} 提供", provider.name)
        : member?.active === false ? `${memberRole} · ${t("已撤销")}` : memberRole,
      tasks: [],
    };
    actorNodes.set(nodeId, node);
    return node;
  }

  for (const item of todos) {
    const current = item.id === todo.id;
    const runs = space.runs.filter((run) => run.todoId === item.id).reverse();
    const activeRuns = runs.filter((run) => inFlight(run) && run.todoVersion === item.version);
    const [active] = activeRuns;
    const visibleRuns = new Set(active ? activeRuns : runs.slice(0, 1));
    const submissions = runs.filter((run) => run.status === "in_review").length;
    const visibleActivities: CollaborationActivity[] = [];
    const task: CollaborationTask = {
      id: item.id,
      title: item.title,
      current,
      ...(active ? runState(active, item) : { status: t(spaceTodoStages[item.status]), tone: todoTones[item.status] }),
      meta: submissions ? [t("Agent 交付 {0} 轮", submissions)] : undefined,
      onOpen: !current && onOpenTodo ? () => onOpenTodo(item.id) : undefined,
      activities: visibleActivities,
    };
    const taskNodeId = `todo:${item.id}`;
    taskNodes.push({ id: taskNodeId, name: item.title, kind: "task", tasks: [task] });
    const taskMembers = new Set<ActorNode>();
    const memberTask = { ...task, activities: [] };
    if (item.assigneeId) {
      const member = actorNode("member", item.assigneeId);
      taskMembers.add(member);
      const id = JSON.stringify(["assignment", taskNodeId, member.id]);
      edges.set(id, { id, source: taskNodeId, target: member.id, kind: "assignment", tasks: [memberTask] });
    }

    // Keep the Todo preview compact while retaining the run history on the matching actors and edges.
    const byAgent = new Map<ActorNode, CollaborationActivity[]>();
    const byDispatch = new Map<TaskEdge, CollaborationActivity[]>();
    for (const run of runs) {
      const agent = actorNode("agent", run.agentId);
      const activity: CollaborationActivity = {
        id: run.id,
        title: agent.role ? `${agent.name} · ${agent.role}` : agent.name,
        ...runState(run, item),
        action: onOpenRun && { label: t("查看执行记录"), onOpen: () => onOpenRun(item.id, run.id) },
      };
      if (visibleRuns.has(run)) visibleActivities.push(activity);
      addActivity(byAgent, agent, activity);
      if (run.dispatchedBy?.trim()) {
        const dispatcher = actorNode("member", run.dispatchedBy);
        taskMembers.add(dispatcher);
        const id = JSON.stringify(["dispatch", dispatcher.id, agent.id]);
        const edge: TaskEdge = edges.get(id) ?? { id, source: dispatcher.id, target: agent.id, kind: "dispatch", tasks: [] };
        edges.set(id, edge);
        addActivity(byDispatch, edge, activity);
      }
    }
    for (const member of taskMembers) member.tasks.push(memberTask);
    for (const [agent, activities] of byAgent) agent.tasks.push({ ...task, activities });
    for (const [edge, activities] of byDispatch) edge.tasks.push({ ...task, activities });
  }

  return <CollaborationGraph nodes={[...taskNodes, ...actorNodes.values()]} edges={[...edges.values()]}
    scopeId={`${space.id}:${todo.id}`} tools={tools} />;
}
