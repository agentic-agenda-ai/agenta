import { useEffect, useState } from "react";
import type { Group, Routine, Todo, Workspace } from "../protocol";
import { useApp } from "../state";
import { copyTextWithFeedback } from "../lib/clipboard";
import { dateTime, formatNeedsMeReason, todoStatusLabel } from "../lib/format";
import { t } from "../lib/i18n";
import { cadenceLabel, routinePhase, routineScopeError } from "../lib/schedule";
import { matchesTodoFollowupTarget } from "../lib/todoLifecycle";
import { RoutineEditor } from "./RoutineEditor";
import { SettingsDisclosure, SettingsPage, SettingsStatus } from "./SettingsPage";
import { routineErrorText } from "./routineText";
import "./RoutinesView.css";

function describeRoutine(routine: Routine, todos: Todo[], groups: Group[], workspaces: Workspace[], now: number) {
  const linkedTodo = todos.find((todo) => todo.id === (routine.todoId ?? routine.lastTodoId));
  const group = groups.find((entry) => entry.id === routine.groupId);
  const workspace = workspaces.find((entry) => entry.id === routine.workspaceId);
  const phase = routinePhase(routine, now);
  const targetError = routine.todoId
    ? !linkedTodo ? "目标 Todo 已删除"
      : !matchesTodoFollowupTarget(linkedTodo, routine) ? "目标 Todo 已完成或归档" : null
    : routineScopeError(routine.groupId, routine.workspaceId, group, workspace);
  const waitingTodo = routine.todoId && phase !== "missed" && phase !== "paused" &&
    (linkedTodo?.status === "blocked" || linkedTodo?.status === "needs_me") ? linkedTodo : null;
  const lastError = routine.lastError ? routineErrorText(routine.lastError) : null;
  const warning = lastError ? `${t("最近错误")} · ${lastError}`
    : targetError && phase !== "triggered" ? t(targetError)
      : waitingTodo ? `${t("关联 Todo")} · ${t(todoStatusLabel[waitingTodo.status])}` : null;
  const active = phase === "scheduled" || phase === "due";
  const attention = Boolean(warning) || phase === "due" || phase === "missed";
  const priority = attention ? 0 : active ? 1 : phase === "paused" ? 2 : 3;
  const orderTime = active && routine.nextRunAt ? Date.parse(routine.nextRunAt)
    : -Date.parse((phase !== "missed" && routine.lastRunAt) || routine.firstRunAt);
  return { routine, linkedTodo, group, workspace, phase, targetError, waitingTodo, lastError, warning, attention, priority, orderTime };
}

function scheduleDate(value: string, timezone: string) {
  try {
    return `${dateTime(value, timezone)} · ${timezone}`;
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    return `${dateTime(value, "UTC")} · UTC`;
  }
}

type RowAction = "pause" | "enable" | "delete";

function RoutineRow({ row, onEdit, onOpenTodo }: {
  row: ReturnType<typeof describeRoutine>;
  onEdit: (reschedule?: boolean) => void;
  onOpenTodo?: (todo: Todo) => void;
}) {
  const { bootstrap, rpc, toast } = useApp();
  const [busy, setBusy] = useState<RowAction | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const { routine, linkedTodo, group, workspace, phase, targetError, waitingTodo, lastError, warning, attention } = row;
  const needsNewTime = phase === "missed" || phase === "triggered";
  const canEdit = !routine.todoId || (!targetError && linkedTodo?.status !== "done");
  const targetNote = targetError === "目标 Todo 已完成或归档" ? t("重新打开这条 Todo 后即可添加跟进。")
    : targetError && targetError !== routine.lastError ? t(targetError) : null;
  const manualFollowup = Boolean(routine.todoId && canEdit && !routine.enabled && (phase === "missed" || lastError));
  const toggle = routine.enabled ? "pause" : targetError || needsNewTime ? null : "enable";
  const status = phase === "triggered" ? t(lastError ? "执行失败" : "已触发")
    : phase === "missed" ? t("已错过")
      : targetError && routine.enabled ? t("阻塞")
        : phase === "due" ? t("已到期") : t(phase === "scheduled" ? "已启用" : "已暂停");
  const next = routine.enabled && routine.nextRunAt;
  const last = phase !== "missed" && routine.lastRunAt;
  const date = scheduleDate(next || last || routine.firstRunAt, routine.timezone);
  const timeLabel = phase === "due" || phase === "missed" ? `${t("原定时间")} · ${date}`
    : next ? t(routine.todoId ? "下次跟进 · {0}" : "下次执行 · {0}", date)
      : last ? `${t("上次触发")} · ${date}` : t("首次执行 · {0}", date);

  async function change(action: RowAction) {
    if (busy) return;
    if (action === "enable" && routinePhase(routine, Date.now()) === "missed") {
      onEdit(true);
      return;
    }
    if (action === "delete" && !window.confirm(t("删除定时任务「{0}」？", routine.title))) return;
    setBusy(action);
    setActionError(null);
    try {
      if (action === "delete") {
        await rpc("routine.delete", { id: routine.id });
        toast(t("定时任务已删除"), "success");
      } else {
        await rpc("routine.setEnabled", { id: routine.id, enabled: action === "enable" });
        toast(t(action === "pause" ? "定时任务已暂停" : "定时任务已启用"), "success");
      }
    } catch (cause) {
      const message = action === "delete" ? t("删除失败。")
        : action === "pause" ? t("暂停失败。")
          : t("启用失败。");
      setActionError(`${message} ${routineErrorText(cause instanceof Error ? cause.message : String(cause))}`);
    } finally {
      setBusy(null);
    }
  }

  return (
    <SettingsDisclosure
      label={<span className="routine-row-copy">
        <strong>{routine.title}</strong>
        <span className="settings-row-meta">
          {routine.originSessionId ? `${t("Agent 安排")} · ` : ""}
          {t(cadenceLabel[routine.cadence])} · {timeLabel}
        </span>
        {warning ? <span className="routine-row-warning">{warning}</span> : null}
      </span>}
      summary={<SettingsStatus tone={attention ? "warn" : phase === "scheduled" ? "ok" : "off"}>
        {status}
      </SettingsStatus>}>
      <dl className="settings-data">
        <dt>{t(routine.todoId ? "复查要求" : "执行内容")}</dt>
        <dd className="routine-prompt">{routine.prompt}</dd>
        <dt>{t("首次执行时间")}</dt>
        <dd>{scheduleDate(routine.firstRunAt, routine.timezone)}</dd>
        {routine.lastRunAt ? <>
          <dt>{t("上次触发")}</dt><dd>{scheduleDate(routine.lastRunAt, routine.timezone)}</dd>
        </> : null}
        {routine.todoId ? <>
          <dt>{t("关联 Todo")}</dt><dd>{linkedTodo?.title ?? t("当前不可用")}</dd>
        </> : <>
          <dt>{t("小组")}</dt><dd>{group?.name ?? t(routine.groupId ? "当前不可用" : "未指定")}</dd>
          <dt>{t("工作区")}</dt><dd>{workspace?.name ?? t(routine.workspaceId ? "当前不可用" : "未指定")}</dd>
        </>}
        {routine.originSessionId ? <>
          <dt>{t("安排方式")}</dt>
          <dd>{t("Agent 在会话中安排，到点回到同一段对话。")}</dd>
        </> : null}
        {lastError ? <>
          <dt>{t("最近错误")}</dt><dd className="routine-error">{lastError}</dd>
        </> : null}
      </dl>
      {targetNote ? <p className="routine-row-note settings-row-meta">{targetNote}</p> : null}
      {waitingTodo ? <p className="routine-row-note settings-row-meta">
        {waitingTodo.needsMeReason ? `${formatNeedsMeReason(waitingTodo.needsMeReason, bootstrap?.pendingActions, waitingTodo.id)} · ` : ""}
        {t("请先处理关联 Todo 中需要你确认的事项。")}
      </p> : null}
      {manualFollowup ? <p className="routine-row-note settings-row-meta">
        {t("核对 Todo 的「对话」，需要手动跟进时，可复制复查要求并在那里发送。")}
      </p> : null}
      {actionError ? <p className="routine-row-note routine-error" role="alert">{actionError}</p> : null}
      <div className="settings-actions" aria-busy={Boolean(busy)}>
        {linkedTodo && linkedTodo.status !== "archived" && onOpenTodo ? (
          <button type="button" className="ghost-button" onClick={() => onOpenTodo(linkedTodo)}>
            {t(routine.todoId ? "查看 Todo" : "查看上次创建的 Todo")}
          </button>
        ) : null}
        {manualFollowup ? <button type="button" className="ghost-button" onClick={() => void copyTextWithFeedback(routine.prompt, toast)}>
          {t("复制复查要求")}
        </button> : null}
        {canEdit ? <button type="button" className="ghost-button" disabled={Boolean(busy)} onClick={() => onEdit()}>{t("编辑")}</button> : null}
        {canEdit && needsNewTime ? <button type="button" className="ghost-button" disabled={Boolean(busy)} onClick={() => onEdit(true)}>
          {t("重新安排")}
        </button> : null}
        {toggle ? <button type="button" className="ghost-button" disabled={Boolean(busy)} onClick={() => void change(toggle)}>
          {busy === "pause" ? t("正在暂停…") : busy === "enable" ? t("正在启用…")
            : t(toggle === "pause" ? "暂停任务" : "启用任务")}
        </button> : null}
        <button type="button" className="settings-entity-delete" disabled={Boolean(busy)} onClick={() => void change("delete")}>
          {busy === "delete" ? t("正在删除…") : t("删除")}
        </button>
      </div>
    </SettingsDisclosure>
  );
}

export function RoutinesView({ todo, onOpenTodo }: { todo?: Todo; onOpenTodo?: (todo: Todo) => void }) {
  const { bootstrap } = useApp();
  const [editing, setEditing] = useState<{ routine?: Routine; reschedule?: boolean } | null>(null);
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 15_000);
    return () => window.clearInterval(timer);
  }, []);
  const routines = bootstrap?.routines ?? [];
  const rows = (todo ? routines.filter((routine) => routine.todoId === todo.id) : routines)
    .map((routine) => describeRoutine(routine, bootstrap?.todos ?? [], bootstrap?.groups ?? [], bootstrap?.workspaces ?? [], now))
    .sort((a, b) => a.priority - b.priority || a.orderTime - b.orderTime || a.routine.id.localeCompare(b.routine.id));
  const followUps = rows.filter(({ routine }) => routine.todoId !== null);
  const closedTodo = todo?.status === "done" || todo?.status === "archived";
  const create = <button type="button" className="primary-button" disabled={closedTodo} onClick={() => setEditing({})}>
    {t(todo ? "添加定时跟进" : "新建例行任务")}
  </button>;

  function list(items: typeof rows, empty: string) {
    return (
      <div className="settings-panel">
        {items.length === 0 ? <p className="settings-empty">{t(empty)}</p> : items.map((row) => (
          <RoutineRow key={row.routine.id} row={row} onOpenTodo={onOpenTodo}
            onEdit={(reschedule) => setEditing({ routine: row.routine, reschedule })} />
        ))}
      </div>
    );
  }

  return (
    <>
      {todo ? (
        <section aria-label={t("定时跟进")}>
          <div className="settings-section-heading">
            <h2 className="settings-section-title">{t("定时跟进")}</h2>{create}
          </div>
          {closedTodo ? <p className="settings-row-meta">{t("重新打开这条 Todo 后即可添加跟进。")}</p> : null}
          {list(followUps, "这条 Todo 还没有定时跟进。")}
        </section>
      ) : (
        <SettingsPage title={t("定时任务")} action={create}
          subtitle={t("例行任务每次创建一条新 Todo。要复查已有 Todo，可在其详情中添加单次跟进。")}>
          <section>
            <h2 className="settings-section-title">{t("例行任务")}</h2>
            {list(rows.filter(({ routine }) => !routine.todoId), "还没有例行任务。")}
          </section>
          <section>
            <h2 className="settings-section-title">{t("Todo 定时跟进")}</h2>
            {list(followUps, "还没有定时跟进。")}
          </section>
        </SettingsPage>
      )}
      {editing ? (
        <RoutineEditor key={editing.routine?.id ?? "new"} routine={editing.routine} todo={todo}
          reschedule={editing.reschedule} onClose={() => setEditing(null)} />
      ) : null}
    </>
  );
}
