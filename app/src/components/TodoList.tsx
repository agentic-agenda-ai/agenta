import { CheckIcon, CircleAlertIcon, CirclePauseIcon, ClockIcon } from "lucide-react";
import { t } from "../lib/i18n";
import type { KeyboardEvent, ReactNode } from "react";
import type { Bootstrap, SessionTurnOutcome, Todo } from "../protocol";
import {
  clockTime,
  dueLabel,
  dateTime,
  followupLabel,
  priorityLabel,
  sourceClass,
  sourceLabel,
  todoStatusLabel,
} from "../lib/format";
import { summarizeTodoTitle, todoStages } from "../lib/todos";
import { isTurnOutcome, todoAttention, todoStepLabel, turnOutcomeLabel,
  type TodoNextStep, type TodoUnreadResult } from "../lib/todoLifecycle";
import type { TodayBucket, TodayEntry } from "../lib/todoAgenda";
import { Avatar, EmptyState } from "./ui";

const todayTitles: Record<TodayBucket, string> = {
  overdue: "已逾期",
  today: "今日到期",
  followup: "今日跟进",
  missed_start: "错过计划开始",
  planned: "今日计划开始",
};

export function TodoTurnResult({ outcome, chip = false }: { outcome: SessionTurnOutcome; chip?: boolean }) {
  const Icon = outcome === "completed" ? CheckIcon : outcome === "failed" ? CircleAlertIcon : CirclePauseIcon;
  return (
    <span className={chip ? "chip todo-turn-result" : "todo-turn-result"} data-outcome={outcome}>
      <Icon aria-hidden="true" />
      {t(turnOutcomeLabel[outcome])}
    </span>
  );
}

export function TodoNewResult({ kind }: { kind: TodoUnreadResult }) {
  return <span className="chip blue">
    {t(kind === "completion" ? "新完成" : kind === "delegation" ? "委派有新结果" : "有新结果")}
  </span>;
}

export function navigateRows(event: KeyboardEvent<HTMLDivElement>) {
  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
  const row = (event.target as HTMLElement).closest<HTMLButtonElement>("button.todo-row");
  if (!row) return;
  const lane = row.closest(".agenda-board-lane");
  const rows = Array.from((lane ?? event.currentTarget).querySelectorAll<HTMLButtonElement>("button.todo-row"));
  const index = rows.indexOf(row);
  if (index === -1) return;
  let target: HTMLButtonElement | undefined;
  switch (event.key) {
    case "Home": target = rows[0]; break;
    case "End": target = rows.at(-1); break;
    case "ArrowUp": target = rows[index - 1]; break;
    case "ArrowDown": target = rows[index + 1]; break;
    case "ArrowLeft":
    case "ArrowRight": {
      if (!lane) return;
      const adjacent = event.key === "ArrowLeft" ? lane.previousElementSibling : lane.nextElementSibling;
      const cards = adjacent?.querySelectorAll<HTMLButtonElement>("button.todo-row");
      if (cards?.length) target = cards[Math.min(index, cards.length - 1)];
      break;
    }
    default: return;
  }
  event.preventDefault();
  if (target) {
    target.focus({ preventScroll: true });
    target.scrollIntoView({ block: "nearest", inline: "nearest" });
  }
}

export function TodoTagChips({ tags, limit }: { tags: string[]; limit: number }) {
  const hidden = tags.slice(limit);
  return <>
    {tags.slice(0, limit).map((tag) => <span className="chip" key={tag} title={tag}>{tag}</span>)}
    {hidden.length > 0 ? <span className="chip dim" title={t("其他标签 · {0}", hidden.join(" · "))}>
      +{hidden.length}
    </span> : null}
  </>;
}

export function TodoList({
  bootstrap,
  todos,
  nextSteps,
  unreadTodoResults,
  needsMeView,
  archiveView,
  agendaBuckets,
  upcomingView,
  empty,
  selectedTodoId,
  onSelect,
}: {
  bootstrap: Bootstrap;
  todos: Todo[];
  nextSteps: ReadonlyMap<string, TodoNextStep>;
  unreadTodoResults: ReadonlyMap<string, TodoUnreadResult>;
  needsMeView: boolean;
  archiveView: boolean;
  upcomingView: boolean;
  agendaBuckets?: ReadonlyMap<string, TodayEntry>;
  empty?: ReactNode;
  selectedTodoId: string | null;
  onSelect: (todo: Todo) => void;
}) {
  const attentionKinds = ["approval", "review", "attention"] as const;
  let groups: { id: string; label: string; items: Todo[] }[];
  if (upcomingView) {
    groups = [{ id: "upcoming", label: t("未来事项"), items: todos }];
  } else if (agendaBuckets) {
    groups = (["overdue", "today", "followup", "missed_start", "planned"] as const).map((bucket) => ({
      id: bucket, label: t(todayTitles[bucket]),
      items: todos.filter((todo) => agendaBuckets.get(todo.id)?.bucket === bucket),
    }));
  } else if (needsMeView) {
    groups = attentionKinds.map((kind) => ({
      id: kind, label: t(todoStepLabel[kind]),
      items: todos.filter((todo) => todoAttention(nextSteps.get(todo.id)) === kind),
    }));
  } else if (archiveView) {
    groups = [{ id: "archived", label: t(todoStatusLabel.archived), items: todos }];
  } else {
    groups = [...todoStages, "archived" as const].map((status) => ({
      id: status, label: t(todoStatusLabel[status]),
      items: todos.filter((todo) => todo.status === status),
    }));
  }
  groups = groups.filter((group) => group.items.length > 0);

  if (groups.length === 0) {
    return <div className="list-scroll">{empty ?? <EmptyState icon="tasks" title={t("没有匹配的 Todo")} />}</div>;
  }

  return (
    <div className="list-scroll todo-rows" onKeyDown={navigateRows}>
      {groups.map((group) => (
        <div key={group.id}>
          <div className="list-group-title">{group.label} · {group.items.length}</div>
          {group.items.map((todo) => {
            const title = summarizeTodoTitle(todo.title);
            const step = nextSteps.get(todo.id);
            const entry = agendaBuckets?.get(todo.id);
            const completedFollowupEntry = todo.status === "done" && entry?.bucket === "followup";
            const time = entry ? new Date(entry.at).toISOString() : undefined;
            const upcomingLabel = entry?.bucket === "planned" ? "计划开始"
              : entry?.bucket === "followup" ? "下次跟进" : "截止";
            const decision = todoAttention(step);
            const nextLine = step?.kind === "approval" || step?.kind === "review"
              ? needsMeView ? step.title : t("{0} · {1}", t(todoStepLabel[step.kind]), step.title)
              : step?.kind === "attention" ? step.reason ?? t(todoStepLabel.attention)
              : step?.kind === "followup" ? (entry?.bucket === "followup" ? t("等待定时跟进") : followupLabel(step.at))
              : step?.kind === "running" ? t(step.label ?? todoStepLabel.running)
              : step?.kind === "unread" ? t(todoStepLabel.unread)
              : step?.kind === "continue" ? t(todoStepLabel.continue)
              : undefined;
            const groupInfo = bootstrap.groups.find((entry) => entry.id === todo.groupId);
            const lead = bootstrap.agents.find((agent) => agent.id === groupInfo?.leadAgentId);
            const assignee = bootstrap.agents.find(
              (agent) => agent.id === todo.assigneeAgentId,
            );
            const running = step?.kind === "running";
            const followup = step?.kind === "followup";
            const unread = step?.kind === "unread";
            const result = unreadTodoResults.get(todo.id);
            return (
              <button
                key={todo.id}
                data-todo-id={todo.id}
                type="button"
                className={`todo-row${selectedTodoId === todo.id ? " selected" : ""}${running ? " is-running" : ""}${unread || result ? " is-unread" : ""}`}
                aria-current={selectedTodoId === todo.id || undefined}
                onClick={() => onSelect(todo)}
              >
                <span className="todo-title" title={title}>{title}</span>
                <div className="todo-meta">
                  <span
                    className={`source-chip ${sourceClass(todo.source)}`}
                    title={sourceLabel(todo.source)}
                  >
                    {sourceLabel(todo.source).split(" · ")[0]}
                  </span>
                  {groupInfo ? (
                    <span className="chip dim">
                      {groupInfo.name}
                    </span>
                  ) : null}
                  {todo.priority === "high" || todo.priority === "urgent" ? (
                    <span className="chip orange">{t(priorityLabel[todo.priority])}</span>
                  ) : null}
                  {result && (result !== "reply" || !unread) ? <TodoNewResult kind={result} /> : null}
                  <TodoTagChips tags={todo.tags} limit={2} />
                  {upcomingView && time ? <span>{t(upcomingLabel)} {dateTime(time)}</span>
                    : time && entry?.bucket === "missed_start" ? <span>{dateTime(time)}</span>
                    : time && entry?.bucket !== "overdue" ? <span>{clockTime(time)}</span>
                    : todo.dueAt ? <span title={dateTime(todo.dueAt)}>{dueLabel(todo.dueAt)}</span> : null}
                  {upcomingView && entry && !completedFollowupEntry && todo.dueAt && Date.parse(todo.dueAt) > entry.at
                    ? <span>{t("截止")} {dateTime(todo.dueAt)}</span> : null}
                  {!completedFollowupEntry && todo.plannedStartAt && entry?.bucket !== "planned" && entry?.bucket !== "missed_start"
                    ? <span className={entry?.missedStart ? "chip orange" : undefined} title={dateTime(todo.plannedStartAt)}>
                        {t(entry?.missedStart ? "错过计划开始" : "计划开始")} {dateTime(todo.plannedStartAt)}
                      </span>
                    : null}
                  <span className="avatar-stack" style={{ marginLeft: "auto" }}>
                    {lead ? <Avatar name={lead.name} color={lead.color} /> : null}
                    {assignee && assignee.id !== lead?.id ? (
                      <Avatar name={assignee.name} color={assignee.color} />
                    ) : null}
                  </span>
                </div>
                {isTurnOutcome(step?.kind) ? <TodoTurnResult outcome={step.kind} /> : nextLine ? (
                  <span className={decision ? "need-line" : running ? "todo-running-line" : followup ? "todo-followup-line" :
                    unread ? "todo-unread-line" : "todo-next-line"}>
                    {running ? <span className="running-spinner" aria-hidden="true" /> : null}
                    {followup ? <ClockIcon className="followup-clock" aria-hidden="true" /> : null}
                    {nextLine}
                  </span>
                ) : null}
                {todo.progressReport ? (
                  <span className="todo-next-line todo-progress-line" title={todo.progressReport.summary}>
                    {t("最近进展 {0}% · {1}", String(todo.progressReport.percent), todo.progressReport.summary)}
                  </span>
                ) : null}
                {!todo.progressReport && todo.progress > 0 && todo.progress < 100 ? (
                  <div className="progress">
                    <i style={{ width: `${todo.progress}%` }} />
                  </div>
                ) : null}
              </button>
            );
          })}
        </div>
      ))}
    </div>
  );
}
