import { useEffect, useState } from "react";
import { clockTime, dateTime } from "../lib/format";
import { t } from "../lib/i18n";
import type { SpaceProject, SpaceSnapshot, SpaceSummary, SpaceTodo } from "../protocol";
import { useApp } from "../state";

const stages = { open: "待安排", in_progress: "进行中", in_review: "待验收" } as const;

type AgendaProject = {
  space: SpaceSnapshot;
  project: SpaceProject;
  items: { todo: SpaceTodo; at?: number }[];
};

type Props = {
  spaces: SpaceSummary[];
  spaceListStatus: "loading" | "ready" | "error";
  now: Date;
  upcoming: boolean;
  onReloadSpaces: () => void;
  onOpenTodo: (spaceId: string, projectId: string, todoId: string) => void;
};

export function SpaceAgenda(props: Props) {
  const [expanded, setExpanded] = useState(false);
  return (
    <details className="space-agenda" onToggle={(event) => setExpanded(event.currentTarget.open)}>
      <summary className="list-group-title">{t("我负责的协作 Todo")}</summary>
      {expanded ? <SpaceAgendaItems {...props} /> : null}
    </details>
  );
}

function SpaceAgendaItems({ spaces, spaceListStatus, now, upcoming, onReloadSpaces, onOpenTodo }: Props) {
  const { connection, rpc } = useApp();
  const [loaded, setLoaded] = useState<{ snapshots: SpaceSnapshot[]; failed: boolean }>();
  const [request, setRequest] = useState(0);

  useEffect(() => {
    if (connection !== "online" || spaceListStatus !== "ready") return;
    let active = true;
    setLoaded(undefined);
    void Promise.allSettled(spaces.map(({ id }) => rpc<SpaceSnapshot>("space.get", { spaceId: id }))).then((results) => {
      if (!active) return;
      setLoaded({
        snapshots: results.flatMap((result) => result.status === "fulfilled" ? [result.value] : []),
        failed: results.some((result) => result.status === "rejected"),
      });
    });
    return () => { active = false; };
  }, [connection, rpc, request, spaceListStatus, spaces]);

  if (connection !== "online") {
    return <p className="space-sidebar-status" role="status">{t("连接恢复后可用")}</p>;
  }
  if (spaceListStatus === "error") {
    return <button type="button" className="side-manage" onClick={onReloadSpaces}>{t("加载失败，重试")}</button>;
  }
  if (spaceListStatus === "loading" || !loaded) {
    return <p className="space-sidebar-status" role="status">{t("正在加载…")}</p>;
  }

  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1).getTime();
  const scheduled: AgendaProject[] = [];
  const unscheduled: AgendaProject[] = [];
  for (const space of loaded.snapshots) {
    if (!space.members.some((member) => member.id === space.actorId && member.active)) continue;
    for (const project of space.projects ?? []) {
      if (project.archived) continue;
      const nextByTodo = new Map<string, number>();
      for (const followup of space.followups ?? []) {
        if (followup.projectId !== project.id || (followup.status !== "scheduled" && followup.status !== "waiting")) continue;
        const at = Date.parse(followup.at);
        if (Number.isFinite(at) && at < (nextByTodo.get(followup.todoId) ?? Infinity)) nextByTodo.set(followup.todoId, at);
      }

      const dated: AgendaProject["items"] = [];
      const undated: AgendaProject["items"] = [];
      for (const todo of space.todos) {
        if ((todo.projectId ?? space.defaultProjectId) !== project.id || todo.assigneeId !== space.actorId || todo.status === "done") continue;
        const at = nextByTodo.get(todo.id);
        if (at === undefined) undated.push({ todo });
        // A pending follow-up from an earlier day still needs attention in Today.
        else if (upcoming ? at >= tomorrow : at < tomorrow) dated.push({ todo, at });
      }
      if (dated.length) scheduled.push({
        space, project, items: dated.sort((a, b) => (a.at ?? Infinity) - (b.at ?? Infinity)),
      });
      if (undated.length) unscheduled.push({ space, project, items: undated });
    }
  }

  return (
    <>
      {[{ label: "已安排跟进", projects: scheduled }, { label: "未安排跟进", projects: unscheduled }]
        .filter((section) => section.projects.length > 0)
        .map((section) => (
          <section key={section.label} aria-label={t(section.label)}>
            <h3 className="list-group-title">{t(section.label)}</h3>
            {section.projects.map(({ space, project, items }) => (
              <section key={`${space.id}/${project.id}`} aria-label={`${space.name} / ${project.name}`}>
                <h4 className="list-group-title">{space.name} / {project.name}</h4>
                {items.map(({ todo, at }) => {
                  const timestamp = at === undefined ? undefined : new Date(at).toISOString();
                  return (
                    <button key={todo.id} type="button" className="todo-row"
                      onClick={() => onOpenTodo(space.id, project.id, todo.id)}>
                      <span className="todo-title">{todo.title}</span>
                      <span className="todo-meta">
                        {todo.status !== "done" ? <span className="chip dim">{t(stages[todo.status])}</span> : null}
                        {timestamp && at !== undefined ? (
                          <time dateTime={timestamp} title={dateTime(timestamp)}>
                            {at < today || upcoming ? dateTime(timestamp) : clockTime(timestamp)}
                          </time>
                        ) : null}
                      </span>
                    </button>
                  );
                })}
              </section>
            ))}
          </section>
        ))}
      {loaded.failed ? (
        <button type="button" className="side-manage" onClick={() => setRequest((current) => current + 1)}>
          {t("加载失败，重试")}
        </button>
      ) : !scheduled.length && !unscheduled.length ? (
        <p className="space-sidebar-status" role="status">{t("此视图没有我负责的协作 Todo")}</p>
      ) : null}
    </>
  );
}
