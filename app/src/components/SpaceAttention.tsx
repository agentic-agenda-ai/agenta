import { useEffect, useState } from "react";
import { t } from "../lib/i18n";
import type { SpaceSnapshot } from "../protocol/SpaceSnapshot";
import type { SpaceSummary } from "../protocol/SpaceSummary";
import type { SpaceTodo } from "../protocol/SpaceTodo";
import type { SpaceWorkerConnection } from "../protocol/SpaceWorkerConnection";
import { useApp } from "../state";

type AttentionTodo = SpaceTodo & { projectId?: string; submittedReviewPolicy?: "assignee" | "two_person" };
type AttentionSpace = Omit<SpaceSnapshot, "todos" | "projects" | "defaultProjectId"> & {
  defaultProjectId?: string;
  projects?: SpaceSnapshot["projects"];
  todos: AttentionTodo[];
};

function canReview(todo: AttentionTodo, space: AttentionSpace) {
  if (todo.status !== "in_review" || !todo.submittedBy ||
      !space.members.some((member) => member.id === space.actorId && member.active)) return false;
  const projectId = todo.projectId ?? space.defaultProjectId;
  if (space.projects?.some((project) => project.id === projectId && project.archived)) return false;
  if (todo.submittedReviewPolicy === "assignee") return todo.assigneeId === space.actorId;
  const contributor = space.agents.find((agent) => agent.id === todo.submittedBy)?.memberId ?? todo.submittedBy;
  return contributor !== space.actorId && space.members.some((member) => member.id === contributor && member.active);
}

function projectLabel(space: AttentionSpace, projectId?: string) {
  const project = space.projects?.find((entry) => entry.id === projectId);
  return project ? `${space.name} / ${project.name}` : space.name;
}

export function SpaceAttention({ spaces, onOpenTodo, onOpenWorker }: {
  spaces: SpaceSummary[];
  onOpenTodo: (spaceId: string, projectId: string | undefined, todoId: string) => void;
  onOpenWorker: (agentId: string) => void;
}) {
  const { rpc, onEvent, connection, bootstrap } = useApp();
  const local = !window.agenta?.remoteId;
  const [snapshots, setSnapshots] = useState<AttentionSpace[]>([]);
  const [workers, setWorkers] = useState<SpaceWorkerConnection[]>([]);

  useEffect(() => {
    if (connection !== "online" || !local) return;
    let active = true;
    let refreshing = false;
    const refresh = async () => {
      if (!active || refreshing) return;
      refreshing = true;
      try {
        const [results, workerResult] = await Promise.all([
          Promise.allSettled(spaces.map(({ id }) => rpc<AttentionSpace>("space.get", { spaceId: id }))),
          rpc<SpaceWorkerConnection[]>("spaceWorker.list").catch(() => []),
        ]);
        if (active) {
          setSnapshots(results.flatMap((result) => result.status === "fulfilled" ? [result.value] : []));
          setWorkers(workerResult ?? []);
        }
      } finally {
        refreshing = false;
      }
    };
    void refresh();
    const timer = window.setInterval(refresh, 5000);
    const unsubscribe = onEvent((event) => {
      if (event.type === "spaceWorkerChanged") void refresh();
    });
    window.addEventListener("focus", refresh);
    return () => {
      active = false;
      window.clearInterval(timer);
      unsubscribe();
      window.removeEventListener("focus", refresh);
    };
  }, [connection, local, rpc, onEvent, spaces]);

  if (connection !== "online" || !local) return null;
  const review = snapshots.flatMap((space) => space.todos
    .filter((todo) => canReview(todo, space)).map((todo) => ({ todo, space })));
  const pending = workers.flatMap((worker) => {
    const { status, run } = worker;
    return status !== "revoked" && status !== "disconnected" &&
      (run?.status === "pending" || run?.status === "ready") ? [{ worker, run }] : [];
  });
  if (!review.length && !pending.length) return null;

  return (
    <section className="space-attention" aria-label={t("需要我处理的协作事项")}>
      <h3>{t("需要我处理的协作事项")}</h3>
      {review.map(({ todo, space }) => {
        const projectId = todo.projectId ?? space.defaultProjectId;
        return (
          <button type="button" className="todo-row" key={`review/${space.id}/${todo.id}`}
            onClick={() => onOpenTodo(space.id, projectId, todo.id)}>
            <strong className="todo-title">{todo.title}</strong>
            <span className="todo-meta"><span className="chip orange">{t("待验收")}</span>{projectLabel(space, projectId)}</span>
          </button>
        );
      })}
      {pending.map(({ worker, run }) => {
        const space = snapshots.find((space) => space.runs.some((item) => item.id === run.runId));
        const todoId = space?.runs.find((item) => item.id === run.runId)?.todoId;
        const todo = space?.todos.find((item) => item.id === todoId);
        const projectId = todo?.projectId ?? space?.defaultProjectId;
        const agentName = bootstrap?.agents.find((agent) => agent.id === worker.agentId)?.name;
        return (
          <button type="button" className="todo-row" key={`worker/${worker.id}/${run.runId}`}
            onClick={() => {
              if (space && todo) onOpenTodo(space.id, projectId, todo.id);
              else onOpenWorker(worker.agentId);
            }}>
            <strong className="todo-title">{run.title}</strong>
            <span className="todo-meta">
              <span className="chip orange">{t(run.status === "pending" ? "等你确认开工" : "等你确认结果")}</span>
              {space ? projectLabel(space, projectId) : agentName}
            </span>
          </button>
        );
      })}
    </section>
  );
}
