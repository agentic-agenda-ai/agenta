import {
  AlarmClock, Archive, CalendarCheck, CalendarClock, CalendarDays, CalendarX2, Circle,
  CircleAlert, CircleCheck, CircleDashed, CirclePause, CirclePlay, ClipboardCheck,
  Check, Clock3, Flag, Link2, MailOpen, MessageCircleQuestion, OctagonPause,
  Pencil, ShieldCheck, type LucideIcon,
} from "lucide-react";
import { useMemo, type KeyboardEvent, type ReactNode } from "react";
import { t } from "../lib/i18n";
import type { Bootstrap, SessionTurnOutcome, Todo, TodoStatus } from "../protocol";
import {
  clockTime, dueLabel, dateTime, followupLabel, priorityLabel, relativeTime, sourceClass, sourceLabel, todoStatusLabel,
} from "../lib/format";
import { summarizeTodoTitle, todoStages } from "../lib/todos";
import { isTurnOutcome, todoAttention, todoStepLabel, turnOutcomeLabel, type TodoNextStep, type TodoUnreadResult } from "../lib/todoLifecycle";
import { todoRowContext } from "../lib/todoPresentation";
import { syncElementAnimations } from "../lib/visibleAnimation";
import type { TodayBucket, TodayEntry } from "../lib/todoAgenda";
import { TodoRowInlineActions, useTodoRowActions, type TodoRowActionsController } from "./TodoRowActions";
import { EmptyState } from "./ui";
import "./todo-list.css";

const statusIcons: Record<TodoStatus, LucideIcon> = {
  unscheduled: CircleDashed, ready: Circle, in_progress: CirclePlay, needs_me: CircleAlert,
  blocked: OctagonPause, done: CircleCheck, archived: Archive,
};

const groupIcons: Record<string, LucideIcon> = {
  ...statusIcons,
  approval: ShieldCheck, review: ClipboardCheck, attention: CircleAlert,
  today: CalendarDays, overdue: AlarmClock, planned: CalendarCheck,
  missed_start: CalendarX2, followup: CalendarClock, upcoming: CalendarDays,
};

export function TodoStageIcon({ status }: { status: TodoStatus }) {
  const Icon = statusIcons[status];
  return <Icon className="todo-stage-icon" data-stage={status} size={14} aria-hidden="true" />;
}

export function TodoGroupTitle({ id, label, count }: { id: string; label: string; count: number }) {
  const Icon = groupIcons[id];
  return (
    <div className="list-group-title todo-group-title" data-stage={id} role="heading" aria-level={2}>
      {Icon ? <Icon size={14} aria-hidden="true" /> : null}
      {label}<span className="todo-group-count"> · {count}</span>
    </div>
  );
}

export function TodoStepIcon({ step }: { step: TodoNextStep }) {
  if (step.kind === "running") {
    return step.queued
      ? <Clock3 size={14} aria-hidden="true" />
      : <span ref={syncElementAnimations} className="running-spinner" aria-hidden="true" />;
  }
  if (step.kind === "followup") return <Clock3 className="followup-clock" size={14} aria-hidden="true" />;
  if (isTurnOutcome(step.kind)) return null;
  const Icon = step.kind === "attention" && step.actionId ? MessageCircleQuestion
    : step.kind === "prerequisite" ? Link2
    : step.kind === "unread" ? MailOpen
    : step.kind === "continue" ? CirclePause
    : groupIcons[step.kind];
  return <Icon size={14} aria-hidden="true" />;
}

const todayTitles: Record<TodayBucket, string> = {
  overdue: "已逾期",
  today: "今日到期",
  followup: "今日跟进",
  missed_start: "错过计划开始",
  planned: "今日计划开始",
};

export function TodoTurnResult({ outcome, chip = false }: { outcome: SessionTurnOutcome; chip?: boolean }) {
  const Icon = outcome === "completed" ? Check : outcome === "failed" ? CircleAlert : CirclePause;
  return (
    <span className={chip ? "chip todo-turn-result" : "todo-turn-result"} data-outcome={outcome}>
      <Icon aria-hidden="true" />
      <span>{t(turnOutcomeLabel[outcome])}</span>
    </span>
  );
}

export function TodoNewResult({ kind }: { kind: TodoUnreadResult }) {
  return <span className="chip blue todo-new-result">
    {t(kind === "completion" ? "新完成" : kind === "delegation" ? "委派有新结果" : "有新结果")}
  </span>;
}

export function navigateRows(event: KeyboardEvent<HTMLDivElement>) {
  if (event.defaultPrevented || event.nativeEvent.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
  const row = (event.target as HTMLElement).closest<HTMLButtonElement>("button.todo-row");
  if (!row) return;
  const lane = row.closest(".agenda-board-lane");
  const rows = Array.from((lane ?? event.currentTarget).querySelectorAll<HTMLButtonElement>("button.todo-row"));
  const index = rows.indexOf(row);
  if (index === -1) return;
  let target: HTMLElement | undefined;
  switch (event.key) {
    case "Home": target = rows[0]; break;
    case "End": target = rows.at(-1); break;
    case "ArrowUp":
      target = rows[index - 1] ?? row.closest(".list-pane")?.querySelector<HTMLElement>(".agenda-list-search input") ?? undefined;
      break;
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

function TodoTagChips({ tags, limit }: { tags: string[]; limit: number }) {
  const hidden = tags.slice(limit);
  return <>
    {tags.slice(0, limit).map((tag) => <span className="chip" key={tag} data-tooltip={tag} data-tooltip-overflow="">{tag}</span>)}
    {hidden.length > 0 ? <span className="chip dim" data-tooltip={t("其他标签 · {0}", hidden.join(" · "))}>
      +{hidden.length}
    </span> : null}
  </>;
}

export function TodoRow({
  todo, step, context, result, hasDraft, selected, onSelect, entry, upcoming, needsMe, layout = "list", rowActions,
}: {
  todo: Todo;
  step?: TodoNextStep;
  context: ReturnType<typeof todoRowContext>;
  result?: TodoUnreadResult;
  hasDraft?: boolean;
  selected: boolean;
  onSelect: (todo: Todo) => void;
  rowActions: TodoRowActionsController;
  entry?: TodayEntry;
  upcoming?: boolean;
  needsMe?: boolean;
  layout?: "list" | "board" | "quadrant";
}) {
  const title = summarizeTodoTitle(todo.title);
  const { info, name, groupLabel, requestedAt, activityAt, teamProgress, pendingQuestions } = context(todo, step);
  const time = entry ? new Date(entry.at).toISOString() : undefined;
  const upcomingLabel = entry?.bucket === "planned" ? "计划开始"
    : entry?.bucket === "followup" ? "下次跟进" : "截止";
  const decision = todoAttention(step);
  const queuedChiefReview = step?.kind === "running" && Boolean(step.queued);
  const activelyRunning = step?.kind === "running" && !queuedChiefReview;
  const hasConcurrentRunning = Boolean(decision && step && "runningSessionId" in step && step.runningSessionId);
  const closed = todo.status === "done" || todo.status === "archived";
  const showStage = entry || layout === "quadrant";
  const priority = todo.priority === "high" || todo.priority === "urgent";
  const matchingFollowup = step?.kind === "followup" && entry?.bucket === "followup" && Date.parse(step.at) === entry.at;
  const stepLabel = step?.kind === "followup"
    ? matchingFollowup ? t("等待定时跟进") : followupLabel(step.at)
    : info?.label;
  const stepClass = decision ? "need-line" : activelyRunning ? "todo-running-line"
    : step?.kind === "followup" ? "todo-followup-line" : step?.kind === "unread" ? "todo-unread-line" : "todo-next-line";
  const due = todo.dueAt && dateTime(todo.dueAt);
  const overdue = !closed && todo.dueAt && Date.parse(todo.dueAt) < Date.now();

  const resultLabel = result === "completion" ? "新完成" : result === "delegation" ? "委派有新结果" : "有新结果";
  const preferResult = Boolean(result && (!step || step.kind === "completed" || step.kind === "continue"));
  const resultStatusNode = preferResult ? (
    <span className="todo-item-next todo-unread-line" data-step="unread">
      <span className="todo-item-status-text">
        <span className="todo-item-label">{t(resultLabel)}</span>
      </span>
    </span>
  ) : null;
  const statusNode = isTurnOutcome(step?.kind) ? (
    <TodoTurnResult outcome={step.kind} />
  ) : step && info ? (
    <span className={`todo-item-next ${stepClass}`} data-step={step.kind} data-due={info.due}
      data-queued={queuedChiefReview ? "" : undefined}
      data-concurrent-running={hasConcurrentRunning ? "" : undefined}
      data-tooltip={[info.label, hasConcurrentRunning ? t("Agent 执行中") : undefined, info.hint].filter(Boolean).join(" · ")}>
      {hasConcurrentRunning ? (
        <span ref={syncElementAnimations} className="running-spinner" aria-hidden="true" />
      ) : !decision && step.kind !== "unread" ? (
        <TodoStepIcon step={step} />
      ) : null}
      <span className="todo-item-status-text">
        <span className="todo-item-label">
          {info.due && !matchingFollowup ? t("已到期") + " · " : ""}
          {stepLabel}
          {hasConcurrentRunning ? ` · ${t("执行中")}` : ""}
        </span>
      </span>
    </span>
  ) : null;
  const headingStatus = resultStatusNode ?? statusNode;
  const draftBadge = hasDraft ? (
    <span className="todo-draft-badge" data-tooltip={t("有未发送的草稿")} aria-label={t("有未发送的草稿")}>
      <Pencil size={12} strokeWidth={1.9} aria-hidden="true" />
    </span>
  ) : null;
  const priorityBadge = priority ? (
    <span className="todo-item-priority" data-priority={todo.priority}
      data-tooltip={`${t("优先级")}：${t(priorityLabel[todo.priority])}`}
      aria-label={`${t("优先级")}：${t(priorityLabel[todo.priority])}`}>
      <Flag size={12} strokeWidth={2} aria-hidden="true" />
    </span>
  ) : null;

  const rightTimeNode = needsMe && requestedAt ? (
    <time className="todo-item-time" dateTime={requestedAt} data-tooltip={dateTime(requestedAt)}>{relativeTime(requestedAt)}</time>
  ) : activityAt ? (
    <time className="todo-item-time" dateTime={activityAt} data-tooltip={dateTime(activityAt)}>{relativeTime(activityAt)}</time>
  ) : null;
  const dueNode = !needsMe && !upcoming && (!time || entry?.bucket === "overdue") && todo.dueAt && due ? (
    <time dateTime={todo.dueAt} className="todo-item-due" data-overdue={!!overdue} data-tooltip={due}>
      <Clock3 size={11} aria-hidden="true" />
      {overdue && entry?.bucket !== "overdue" ? t("已逾期") + " " : `${t("截止")} `}{dueLabel(todo.dueAt)}
    </time>
  ) : null;

  return (
    <div
      className="todo-row-wrap"
      onContextMenu={(event) => {
        event.preventDefault();
        event.stopPropagation();
        const origin = event.currentTarget.querySelector<HTMLButtonElement>(":scope > button.todo-row");
        if (!origin) return;
        const keyboard = event.button === -1 || (event.clientX === 0 && event.clientY === 0);
        const rect = origin.getBoundingClientRect();
        rowActions.openMenu(todo, origin,
          keyboard ? rect.left : event.clientX,
          keyboard ? rect.bottom + 4 : event.clientY);
      }}
    >
      <button
        type="button"
        data-todo-id={todo.id}
        data-closed={closed ? "" : undefined}
        className={`todo-row todo-item${selected ? " selected" : ""}${activelyRunning || hasConcurrentRunning ? " is-running" : ""}${step?.kind === "unread" || result ? " is-unread" : ""}`}
        aria-current={selected || undefined}
        aria-haspopup="menu"
        aria-controls={rowActions.menuId}
        aria-expanded={rowActions.menuOpenTodoId === todo.id}
        aria-keyshortcuts="Shift+F10 ContextMenu"
        onKeyDown={(event) => {
          if (event.altKey || event.ctrlKey || event.metaKey) return;
          if (event.key !== "ContextMenu" && !(event.shiftKey && event.key === "F10")) return;
          event.preventDefault();
          event.stopPropagation();
          const rect = event.currentTarget.getBoundingClientRect();
          rowActions.openMenu(todo, event.currentTarget, rect.left, rect.bottom + 4);
        }}
        onClick={(event) => {
          event.currentTarget.focus({ preventScroll: true });
          onSelect(todo);
        }}
      >
      <span className="todo-item-heading">
        <span className="todo-title" data-tooltip={todo.title.trim()} data-tooltip-overflow={title === todo.title.trim() ? "" : undefined}>{title}</span>
        {headingStatus}
      </span>
      <span className="todo-item-subline">
        <span className="todo-meta">
          {/* Self-entered Todos are the default; only external provenance earns a chip. */}
          {todo.source && todo.source.kind !== "manual" && todo.source.kind !== "capture" ? (
            <span className={`source-chip ${sourceClass(todo.source)}`} data-tooltip={sourceLabel(todo.source)}>
              {sourceLabel(todo.source).split(" · ")[0]}
            </span>
          ) : null}
          {showStage ? (
            <span className="todo-item-stage"><TodoStageIcon status={todo.status} />{t(todoStatusLabel[todo.status])}</span>
          ) : null}
          {name ? (
            <span className="todo-item-owner" data-tooltip={[groupLabel, name].filter(Boolean).join(" · ")}>
              {name}
            </span>
          ) : groupLabel ? <span className="todo-item-group" data-tooltip={groupLabel} data-tooltip-overflow="">{groupLabel}</span> : null}
          {!closed && pendingQuestions > 0 ? (
            <span className="todo-item-team" data-tooltip={t("有 {0} 个待答复问题", pendingQuestions)}>
              <MessageCircleQuestion size={12} aria-hidden="true" /> {t("{0} 个待答", pendingQuestions)}
            </span>
          ) : null}
          {teamProgress ? <span className="todo-item-team">{teamProgress}</span> : null}
          <TodoTagChips tags={todo.tags} limit={layout === "list" ? 2 : 1} />
          {!needsMe && upcoming && time ? <span>{t(upcomingLabel)} {dateTime(time)}</span>
            : !needsMe && time && entry?.bucket === "missed_start" ? <span>{dateTime(time)}</span>
            : !needsMe && time && entry?.bucket !== "overdue" ? (
              <span>{entry?.bucket === "followup" && entry.at <= Date.now() ? t("已到期") + " " : ""}{clockTime(time)}</span>
            ) : null}
          {!needsMe && upcoming && entry && !closed && todo.dueAt && Date.parse(todo.dueAt) > entry.at
            ? <span>{t("截止")} {due}</span> : null}
          {!needsMe && !closed && todo.plannedStartAt && entry?.bucket !== "planned" && entry?.bucket !== "missed_start"
            ? <time dateTime={todo.plannedStartAt} className={entry?.missedStart ? "chip orange" : undefined} data-tooltip={dateTime(todo.plannedStartAt)}>
                {t(entry?.missedStart ? "错过计划开始" : "计划开始")} {dateTime(todo.plannedStartAt)}
              </time>
            : null}
          {dueNode}
          {draftBadge || priorityBadge || rightTimeNode ? (
            <span className="todo-meta-end">
              {draftBadge}
              {priorityBadge}
              {rightTimeNode}
            </span>
          ) : null}
        </span>
      </span>
      </button>
      <TodoRowInlineActions todo={todo} actions={rowActions} />
    </div>
  );
}

export function TodoList({
  bootstrap,
  todos,
  nextSteps,
  unreadTodoResults,
  draftTodoIds,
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
  draftTodoIds?: ReadonlySet<string>;
  needsMeView: boolean;
  archiveView: boolean;
  upcomingView: boolean;
  agendaBuckets?: ReadonlyMap<string, TodayEntry>;
  empty?: ReactNode;
  selectedTodoId: string | null;
  onSelect: (todo: Todo) => void;
}) {
  const context = useMemo(() => todoRowContext(bootstrap), [bootstrap]);
  const rowActions = useTodoRowActions();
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
    return <>
      <div className="list-scroll todo-list-empty">{empty ?? <EmptyState icon="tasks" title={t("没有匹配的 Todo")} />}</div>
      {rowActions.overlays}
    </>;
  }

  return (
    <>
      <div className="list-scroll todo-rows" onKeyDown={navigateRows}>
        {groups.map((group) => (
          <div key={group.id} role="group" aria-label={group.label}>
            <TodoGroupTitle id={group.id} label={group.label} count={group.items.length} />
            {group.items.map((todo) => (
              <TodoRow key={todo.id} todo={todo} step={nextSteps.get(todo.id)} context={context}
                result={unreadTodoResults.get(todo.id)} hasDraft={draftTodoIds?.has(todo.id)}
                selected={selectedTodoId === todo.id} onSelect={onSelect} rowActions={rowActions}
                entry={agendaBuckets?.get(todo.id)} upcoming={upcomingView} needsMe={needsMeView} />
            ))}
          </div>
        ))}
      </div>
      {rowActions.overlays}
    </>
  );
}
