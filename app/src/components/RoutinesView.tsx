import { useState } from "react";
import type { Routine, Todo } from "../protocol";
import { useApp } from "../state";
import { dateTime } from "../lib/format";
import { t } from "../lib/i18n";
import { cadenceLabel } from "../lib/schedule";
import { RoutineEditor } from "./RoutineEditor";
import { SettingsDisclosure, SettingsPage, SettingsStatus } from "./SettingsPage";

function RoutineRow({ routine, onEdit, onOpenTodo }: {
  routine: Routine;
  onEdit: () => void;
  onOpenTodo?: (todo: Todo) => void;
}) {
  const { bootstrap, rpc, toast } = useApp();
  const [busy, setBusy] = useState(false);
  const linkedId = routine.todoId ?? routine.lastTodoId;
  const linkedTodo = bootstrap?.todos.find((todo) => todo.id === linkedId);
  const group = bootstrap?.groups.find((entry) => entry.id === routine.groupId);
  const workspace = bootstrap?.workspaces.find((entry) => entry.id === routine.workspaceId);
  const finished = routine.cadence === "once" && !routine.nextRunAt && routine.lastRunAt !== null &&
    Date.parse(routine.lastRunAt) >= Date.parse(routine.firstRunAt);
  const status = finished ? (routine.lastError ? "执行失败" : "已触发") : routine.enabled ? "已启用" : "已暂停";
  const next = routine.enabled && routine.nextRunAt;
  const when = next || routine.lastRunAt || routine.firstRunAt;
  const date = dateTime(when, routine.timezone);
  const timeLabel = next ? t("下次执行 · {0}", date) : routine.lastRunAt ? t("上次执行 · {0}", date) : t("首次执行 · {0}", date);

  async function change(action: "toggle" | "delete") {
    if (busy || (action === "delete" && !window.confirm(t("删除定时任务「{0}」？", routine.title)))) return;
    setBusy(true);
    try {
      if (action === "delete") {
        await rpc("routine.delete", { id: routine.id });
        toast(t("定时任务已删除"), "success");
      } else {
        await rpc("routine.setEnabled", { id: routine.id, enabled: !routine.enabled });
        toast(t(routine.enabled ? "定时任务已暂停" : "定时任务已启用"), "success");
      }
    } catch {
      // The RPC toast reports the error. The row continues to reflect the daemon state.
    } finally {
      setBusy(false);
    }
  }

  return (
    <SettingsDisclosure
      label={<span className="routine-row-copy">
        <strong>{routine.title}</strong>
        <span className="settings-row-meta">
          {routine.originSessionId ? `${t("Agent 安排")} · ` : ""}
          {t(cadenceLabel[routine.cadence])} · {timeLabel}
          {routine.timezone !== Intl.DateTimeFormat().resolvedOptions().timeZone ? ` (${routine.timezone})` : ""}
        </span>
      </span>}
      summary={<SettingsStatus tone={routine.lastError ? "warn" : routine.enabled && !finished ? "ok" : "off"}>
        {t(status)}
      </SettingsStatus>}>
      <dl className="settings-data">
        <dt>{t(routine.todoId ? "复查要求" : "执行内容")}</dt>
        <dd className="routine-prompt">{routine.prompt}</dd>
        <dt>{t("首次执行时间")}</dt>
        <dd>{dateTime(routine.firstRunAt, routine.timezone)} · {routine.timezone}</dd>
        {routine.lastRunAt ? <>
          <dt>{t("上次执行")}</dt><dd>{dateTime(routine.lastRunAt, routine.timezone)}</dd>
        </> : null}
        {routine.todoId ? <>
          <dt>{t("关联 Todo")}</dt><dd>{linkedTodo?.title ?? t("当前不可用")}</dd>
        </> : <>
          <dt>{t("小组")}</dt><dd>{group?.name ?? t(routine.groupId ? "当前不可用" : "未指定")}</dd>
          <dt>{t("工作区")}</dt><dd>{workspace?.name ?? t(routine.workspaceId ? "当前不可用" : "未指定")}</dd>
        </>}
        {routine.originSessionId ? <>
          <dt>{t("安排方式")}</dt><dd>{t("Agent 在会话中安排，到点回到同一段对话")}</dd>
        </> : null}
        {routine.lastError ? <>
          <dt>{t("最近错误")}</dt><dd className="routine-error">{t(routine.lastError)}</dd>
        </> : null}
      </dl>
      <div className="settings-actions">
        {linkedTodo && linkedTodo.status !== "archived" && onOpenTodo ? (
          <button type="button" className="ghost-button" onClick={() => onOpenTodo(linkedTodo)}>
            {t(routine.todoId ? "查看 Todo" : "查看上次创建的 Todo")}
          </button>
        ) : null}
        <button type="button" className="ghost-button" disabled={busy} onClick={onEdit}>{t("编辑")}</button>
        {!finished ? <button type="button" className="ghost-button" disabled={busy} onClick={() => void change("toggle")}>
          {t(routine.enabled ? "暂停任务" : "启用任务")}
        </button> : null}
        <button type="button" className="settings-entity-delete" disabled={busy} onClick={() => void change("delete")}>
          {t("删除")}
        </button>
      </div>
    </SettingsDisclosure>
  );
}

export function RoutinesView({ todo, onOpenTodo }: { todo?: Todo; onOpenTodo?: (todo: Todo) => void }) {
  const { bootstrap } = useApp();
  const [editing, setEditing] = useState<string | null>(null);
  const routines = bootstrap?.routines ?? [];
  const editingRoutine = routines.find((routine) => routine.id === editing);
  const followUps = routines.filter((routine) => todo ? routine.todoId === todo.id : routine.todoId !== null);
  const closedTodo = todo?.status === "done" || todo?.status === "archived";
  const create = <button type="button" className="primary-button" disabled={closedTodo} onClick={() => setEditing("new")}>
    {t(todo ? "添加定时跟进" : "新建例行任务")}
  </button>;

  function list(items: Routine[], empty: string) {
    return (
      <div className="settings-panel">
        {items.length === 0 ? <p className="settings-empty">{t(empty)}</p> : items.map((routine) => (
          <RoutineRow key={routine.id} routine={routine} onEdit={() => setEditing(routine.id)} onOpenTodo={onOpenTodo} />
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
            {list(routines.filter((routine) => !routine.todoId), "还没有例行任务。")}
          </section>
          <section>
            <h2 className="settings-section-title">{t("Todo 定时跟进")}</h2>
            {list(followUps, "还没有定时跟进。")}
          </section>
        </SettingsPage>
      )}
      {editing === "new" || editingRoutine ? (
        <RoutineEditor key={editing} routine={editingRoutine} todo={todo} onClose={() => setEditing(null)} />
      ) : null}
    </>
  );
}
