import type { ReactNode } from "react";
import { t } from "../lib/i18n";
import type { SpaceRun, SpaceSnapshot, SpaceTodo } from "../protocol";
import { CollaborationGraph, type CollaborationActivity, type CollaborationTask } from "./CollaborationGraph";

export const spaceTodoStages = { open: "待开始", in_progress: "进行中", in_review: "待验收", done: "已完成" } as const;
export const spaceRunStages = { queued: "排队中", running: "运行中", in_review: "待验收", failed: "执行失败" } as const;

const todoTones = { open: "waiting", in_progress: undefined, in_review: "waiting", done: "completed" } as const;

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

  function taskFor(item: SpaceTodo, current = false): CollaborationTask {
    const runs = space.runs.filter((run) => run.todoId === item.id).reverse();
    const activeRuns = runs.filter((run) => inFlight(run) && run.todoVersion === item.version);
    const [active] = activeRuns;
    const visibleRuns = active ? activeRuns : runs.slice(0, 1);
    const submissions = runs.filter((run) => run.status === "in_review").length;
    return {
      id: item.id,
      title: item.title,
      current,
      ...(active ? runState(active, item) : { status: t(spaceTodoStages[item.status]), tone: todoTones[item.status] }),
      meta: submissions ? [t("Agent 交付 {0} 轮", submissions)] : undefined,
      onOpen: !current && onOpenTodo ? () => onOpenTodo(item.id) : undefined,
      activities: visibleRuns.map((run) => {
        const agent = agents.get(run.agentId);
        const owner = agent ? members.get(agent.memberId) : undefined;
        const title = agent?.name ?? t("Agent");
        return {
          id: run.id,
          title: owner ? `${title} · ${t("由 {0} 提供", owner.name)}` : title,
          ...runState(run, item),
          action: onOpenRun && { label: t("查看执行记录"), onOpen: () => onOpenRun(item.id, run.id) },
        };
      }),
    };
  }

  function participantFor(id: string | undefined, tasks: readonly CollaborationTask[]) {
    const member = id ? members.get(id) : undefined;
    return {
      id: id ? `member:${id}` : "unassigned",
      name: member?.name ?? t("未指派"),
      role: member && !member.active ? `${t("负责人")} · ${t("已撤销")}` : t("负责人"),
      tasks,
    };
  }

  const byAssignee = new Map<string | undefined, CollaborationTask[]>();
  for (const child of children) {
    const tasks = byAssignee.get(child.assigneeId);
    if (tasks) tasks.push(taskFor(child));
    else byAssignee.set(child.assigneeId, [taskFor(child)]);
  }

  const root = { ...participantFor(todo.assigneeId, [taskFor(todo, true)]), id: `todo:${todo.id}` };
  const branches = Array.from(byAssignee, ([id, tasks]) => participantFor(id, tasks));
  return <CollaborationGraph root={root} branches={branches} tools={tools} />;
}
