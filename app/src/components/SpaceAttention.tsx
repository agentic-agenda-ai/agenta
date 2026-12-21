import { t } from "../lib/i18n";
import { agentNameForId } from "../lib/entityLifecycle";
import type { SpaceSummary } from "../protocol/SpaceSummary";
import type { SpaceTodo } from "../protocol/SpaceTodo";
import type { SpaceWorkerConnection, SpaceWorkerRun } from "../protocol";
import { useApp } from "../state";
import { useSpaceSnapshots, type AgendaSpace } from "./SpaceAgenda";
import { belongsToSpace } from "./SpaceLocalAgent";
import { useSpaceWorkerConnections, workerHasCredential } from "./SpaceWorkerSettings";

function projectFor(todo: SpaceTodo, space: AgendaSpace) {
  return todo.projectId ?? space.defaultProjectId ?? space.projects?.[0]?.id;
}

function canOpenProject(space: AgendaSpace, projectId?: string) {
  return !space.projects?.length || space.projects.some((project) => project.id === projectId && !project.archived);
}

function canReview(todo: SpaceTodo, space: AgendaSpace) {
  if (todo.status !== "in_review" || !todo.submittedBy ||
      !space.members.some((member) => member.id === space.actorId && member.active)) return false;
  if (!canOpenProject(space, projectFor(todo, space))) return false;
  if (todo.submittedReviewPolicy === "assignee") return todo.assigneeId === space.actorId;
  const contributor = space.agents.find((agent) => agent.id === todo.submittedBy)?.memberId ?? todo.submittedBy;
  return contributor !== space.actorId && space.members.some((member) => member.id === contributor && member.active);
}

function projectLabel(space: AgendaSpace, projectId?: string) {
  const project = space.projects?.find((entry) => entry.id === projectId);
  return project ? `${space.name} / ${project.name}` : space.name;
}

export function SpaceAttention({ spaces, onOpenTodo, onOpenWorker }: {
  spaces: SpaceSummary[];
  onOpenTodo: (spaceId: string, projectId: string | undefined, todoId: string) => void;
  onOpenWorker: (agentId: string) => void;
}) {
  const { connection, bootstrap } = useApp();
  const local = !window.agenta?.remoteId;
  const online = connection === "online";
  const { loaded, retry } = useSpaceSnapshots(spaces, local && online, true);
  const { shares, status, refresh } = useSpaceWorkerConnections(local);

  if (!local) return null;
  const snapshots = loaded?.snapshots ?? [];
  const review = snapshots.flatMap((space) => space.todos
    .filter((todo) => canReview(todo, space)).map((todo) => ({ todo, space })));
  const pending = new Map<string, { worker: SpaceWorkerConnection; run: SpaceWorkerRun }>();
  if (online && status === "ready") for (const worker of shares) {
    const { run } = worker;
    if (!workerHasCredential(worker) || (run?.status !== "pending" && run?.status !== "ready")) continue;
    const key = JSON.stringify([worker.source, run.runId]);
    const previous = pending.get(key);
    if (!previous || (previous.run.status === "pending" && run.status === "ready") ||
      (previous.run.status === run.status && previous.worker.status !== "online" && worker.status === "online")) {
      pending.set(key, { worker, run });
    }
  }
  const loading = online && (!loaded || status === "loading");
  const failed = online && (loaded?.failed || status === "error");
  if (online && !loading && !failed && !review.length && !pending.size) return null;

  return (
    <section className="space-attention" aria-label={t("需要我处理的协作事项")}>
      <h3>{t("需要我处理的协作事项")}</h3>
      {!online ? <p className="space-sidebar-status" role="status">{t("连接恢复后可用")}</p> : null}
      {loading ? <p className="space-sidebar-status" role="status">{t("正在加载…")}</p> : null}
      {review.map(({ todo, space }) => {
        const projectId = projectFor(todo, space);
        return (
          <button type="button" className="todo-row" key={`review/${space.id}/${todo.id}`}
            onClick={() => onOpenTodo(space.id, projectId, todo.id)}>
            <strong className="todo-title" data-tooltip={todo.title} data-tooltip-overflow="">{todo.title}</strong>
            <span className="todo-meta"><span className="chip orange">{t("待验收")}</span>{projectLabel(space, projectId)}</span>
          </button>
        );
      })}
      {[...pending].map(([key, { worker, run }]) => {
        const space = snapshots.find((space) => belongsToSpace(worker, space.id));
        const hubRun = space?.runs.find((item) => item.id === run.runId);
        const todo = space?.todos.find((item) => item.id === hubRun?.todoId);
        const projectId = todo && space ? projectFor(todo, space) : undefined;
        const linked = space && todo && canOpenProject(space, projectId) &&
          space.members.some((member) => member.id === space.actorId && member.active) &&
          space.runs.filter((item) => item.todoId === todo.id).at(-1)?.id === run.runId &&
          shares.filter((share) => share.run?.runId === run.runId && belongsToSpace(share, space.id) && workerHasCredential(share)).length === 1;
        const agentName = agentNameForId(worker.agentId, bootstrap?.agents ?? []);
        return (
          <button type="button" className="todo-row" key={key}
            onClick={() => {
              if (linked && space && todo) onOpenTodo(space.id, projectId, todo.id);
              else onOpenWorker(worker.agentId);
            }}>
            <strong className="todo-title" data-tooltip={run.title} data-tooltip-overflow="">{run.title}</strong>
            <span className="todo-meta">
              <span className="chip orange">{t(run.status === "pending" ? "等你确认开工" : "等你确认结果")}</span>
              {space ? projectLabel(space, projectId) : agentName}
            </span>
          </button>
        );
      })}
      {failed ? <button type="button" className="side-manage" onClick={() => {
        if (loaded?.failed) retry();
        if (status === "error") refresh();
      }}>{t("加载失败，重试")}</button> : null}
    </section>
  );
}
