import { useEffect, useState } from "react";
import { clockTime, dateTime } from "../lib/format";
import { t } from "../lib/i18n";
import type { SpaceSnapshot, SpaceSummary, SpaceTodo } from "../protocol";
import { useApp } from "../state";

const stages = { open: "待安排", in_progress: "进行中", in_review: "待验收" } as const;

type AgendaProject = {
  space: AgendaSpace;
  project?: SpaceSnapshot["projects"][number];
  items: { todo: SpaceTodo; at?: number }[];
};

// Older Hubs still expose space-wide Todos without project fields.
export type AgendaSpace = Omit<SpaceSnapshot, "projects" | "defaultProjectId"> &
  Partial<Pick<SpaceSnapshot, "projects" | "defaultProjectId">>;

type Props = {
  spaces: SpaceSummary[];
  spaceListStatus: "loading" | "ready" | "error";
  now: Date;
  upcoming: boolean;
  onReloadSpaces: () => void;
  onOpenTodo: (spaceId: string, projectId: string | undefined, todoId: string) => void;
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

export function useSpaceSnapshots(spaces: SpaceSummary[], enabled: boolean, background = false) {
  const { onEvent, rpc } = useApp();
  const scope = JSON.stringify(spaces.map(({ id }) => id).sort());
  const [loaded, setLoaded] = useState<{ scope: string; snapshots: AgendaSpace[]; failed: boolean }>();
  const [request, setRequest] = useState(0);

  useEffect(() => {
    if (!enabled) {
      setLoaded(undefined);
      return;
    }
    let active = true;
    let refreshing = false;
    let changed = false;
    const ids: string[] = JSON.parse(scope);
    async function refresh() {
      if (refreshing) return;
      refreshing = true;
      do {
        changed = false;
        const results = await Promise.allSettled(ids.map((id) => rpc<AgendaSpace>("space.get", { spaceId: id })));
        if (active) {
          setLoaded({
            scope,
            snapshots: results.flatMap((result) => result.status === "fulfilled" ? [result.value] : []),
            failed: results.some((result) => result.status === "rejected"),
          });
        }
      } while (active && changed);
      refreshing = false;
    }
    void refresh();
    const timer = background ? window.setInterval(refresh, 5000) : undefined;
    const unsubscribe = onEvent((event) => {
      if (event.type !== "spaceWorkerChanged") return;
      changed = true;
      void refresh();
    });
    window.addEventListener("focus", refresh);
    return () => {
      active = false;
      window.clearInterval(timer);
      unsubscribe();
      window.removeEventListener("focus", refresh);
    };
  }, [background, enabled, onEvent, request, rpc, scope]);

  return {
    loaded: enabled && loaded?.scope === scope ? loaded : undefined,
    retry: () => setRequest((current) => current + 1),
  };
}

function SpaceAgendaItems({ spaces, spaceListStatus, now, upcoming, onReloadSpaces, onOpenTodo }: Props) {
  const { connection } = useApp();
  const { loaded, retry } = useSpaceSnapshots(spaces, connection === "online" && spaceListStatus === "ready");

  if (connection !== "online") {
    return <p className="space-sidebar-status" role="status">{t("连接恢复后可用")}</p>;
  }
  if (spaceListStatus === "error") {
    return <button type="button" className="side-manage" onClick={onReloadSpaces}>{t("加载失败，重试")}</button>;
  }
  if (spaceListStatus === "loading" || !loaded) {
    return <p className="space-sidebar-status" role="status">{t("正在加载…")}</p>;
  }

  const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1).getTime();
  const overdue: AgendaProject[] = [];
  const scheduled: AgendaProject[] = [];
  const unscheduled: AgendaProject[] = [];
  for (const space of loaded.snapshots) {
    if (!space.members.some((member) => member.id === space.actorId && member.active)) continue;
    for (const project of space.projects ?? [undefined]) {
      if (project?.archived) continue;
      const defaultProjectId = space.defaultProjectId ?? space.projects?.[0]?.id;
      const projectId = project?.id ?? defaultProjectId;
      const nextByTodo = new Map<string, number>();
      const hasSchedule = new Set<string>();
      for (const followup of space.followups ?? []) {
        if ((followup.projectId ?? defaultProjectId) !== projectId ||
            (followup.status !== "scheduled" && followup.status !== "waiting")) continue;
        const at = Date.parse(followup.at);
        if (!Number.isFinite(at)) continue;
        hasSchedule.add(followup.todoId);
        if ((upcoming ? at >= tomorrow : at < tomorrow) && at < (nextByTodo.get(followup.todoId) ?? Infinity)) {
          nextByTodo.set(followup.todoId, at);
        }
      }

      const late: AgendaProject["items"] = [];
      const dated: AgendaProject["items"] = [];
      const undated: AgendaProject["items"] = [];
      for (const todo of space.todos) {
        if ((todo.projectId ?? defaultProjectId) !== projectId || todo.assigneeId !== space.actorId || todo.status === "done") continue;
        const at = nextByTodo.get(todo.id);
        if (at === undefined) {
          if (!upcoming && !hasSchedule.has(todo.id)) undated.push({ todo });
        } else if (at < now.getTime()) late.push({ todo, at });
        else dated.push({ todo, at });
      }
      if (late.length) overdue.push({
        space, project, items: late.sort((a, b) => (a.at ?? Infinity) - (b.at ?? Infinity)),
      });
      if (dated.length) scheduled.push({
        space, project, items: dated.sort((a, b) => (a.at ?? Infinity) - (b.at ?? Infinity)),
      });
      if (undated.length) unscheduled.push({ space, project, items: undated });
    }
  }

  return (
    <>
      {[
        { label: "已过期的跟进", projects: overdue },
        { label: "已安排跟进", projects: scheduled },
        { label: "未安排跟进", projects: unscheduled },
      ]
        .filter((section) => section.projects.length > 0)
        .map((section) => (
          <section key={section.label} aria-label={t(section.label)}>
            <h3 className="list-group-title">{t(section.label)}</h3>
            {section.projects.map(({ space, project, items }) => {
              const label = project ? `${space.name} / ${project.name}` : space.name;
              return (
                <section key={`${space.id}/${project?.id ?? ""}`} aria-label={label}>
                  <h4 className="list-group-title">{label}</h4>
                  {items.map(({ todo, at }) => {
                    const timestamp = at === undefined ? undefined : new Date(at).toISOString();
                    return (
                      <button key={todo.id} type="button" className="todo-row"
                        onClick={() => onOpenTodo(space.id, project?.id ?? space.defaultProjectId, todo.id)}>
                        <span className="todo-title" data-tooltip={todo.title} data-tooltip-overflow="">{todo.title}</span>
                        <span className="todo-meta">
                          {todo.status !== "done" ? <span className="chip dim">{t(stages[todo.status])}</span> : null}
                          {timestamp && at !== undefined ? (
                            <time dateTime={timestamp} data-tooltip={dateTime(timestamp)}>
                              {at < now.getTime() || upcoming ? dateTime(timestamp) : clockTime(timestamp)}
                            </time>
                          ) : null}
                        </span>
                      </button>
                    );
                  })}
                </section>
              );
            })}
          </section>
        ))}
      {loaded.failed ? (
        <button type="button" className="side-manage" onClick={retry}>
          {t("加载失败，重试")}
        </button>
      ) : !overdue.length && !scheduled.length && !unscheduled.length ? (
        <p className="space-sidebar-status" role="status">{t("此视图没有我负责的协作 Todo")}</p>
      ) : null}
    </>
  );
}
