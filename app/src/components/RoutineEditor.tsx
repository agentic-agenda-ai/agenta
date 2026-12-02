import { useId, useState } from "react";
import type { Routine, SaveRoutineParams, Todo } from "../protocol";
import { useApp } from "../state";
import { t } from "../lib/i18n";
import { cadenceLabel, inOneHour, localDateTimeInput, routineTiming } from "../lib/schedule";
import { summarizeTodoTitle } from "../lib/todos";
import { ChoiceSelect } from "./ChoiceControls";
import { ScheduleTimeField } from "./ScheduleTimeField";
import { Modal } from "./ui";

export function RoutineEditor({ routine, todo, onClose }: {
  routine?: Routine;
  todo?: Todo;
  onClose: () => void;
}) {
  const { bootstrap, rpc, toast } = useApp();
  const formId = useId();
  const todoId = routine?.todoId ?? todo?.id ?? null;
  const [title, setTitle] = useState(routine?.title ?? (todo ? summarizeTodoTitle(todo.title) : ""));
  const [prompt, setPrompt] = useState(routine?.prompt ?? "");
  const [first, setFirst] = useState(() => routine ? localDateTimeInput(new Date(routine.firstRunAt)) : inOneHour());
  const [cadence, setCadence] = useState<Routine["cadence"]>(todoId ? "once" : routine?.cadence ?? "once");
  const [groupId, setGroupId] = useState(routine?.groupId ?? "");
  const [workspaceId, setWorkspaceId] = useState(routine?.workspaceId ?? "");
  const [saving, setSaving] = useState(false);
  const timing = routineTiming(first, cadence, routine);
  const groups = bootstrap?.groups ?? [];
  const workspaces = bootstrap?.workspaces ?? [];
  const group = groups.find((entry) => entry.id === groupId);
  const workspace = workspaces.find((entry) => entry.id === workspaceId);
  const invalidScope = !todoId && Boolean((groupId && !group) || (workspaceId && !workspace) ||
    (workspaceId && group?.allowedWorkspaceIds.length && !group.allowedWorkspaceIds.includes(workspaceId)));
  const dialogTitle = todoId
    ? (routine ? t("编辑定时跟进") : t("添加定时跟进"))
    : (routine ? t("编辑例行任务") : t("新建例行任务"));

  async function save() {
    if (saving || !title.trim() || !prompt.trim() || invalidScope) return;
    const schedule = routineTiming(first, cadence, routine);
    if (!schedule) {
      toast(t("请选择未来有效的本地时间。"), "warning");
      return;
    }
    setSaving(true);
    try {
      await rpc("routine.save", {
        id: routine?.id ?? null, title: title.trim(), prompt: prompt.trim(), ...schedule, cadence, todoId,
        ...(todoId ? {} : { groupId: groupId || null, workspaceId: workspaceId || null }),
      } satisfies SaveRoutineParams);
      toast(t(todoId ? "定时跟进已保存" : "例行任务已保存"), "success");
      onClose();
    } catch {
      // The RPC toast explains the failure. Keep the draft for retry.
    } finally {
      setSaving(false);
    }
  }

  return (
    <Modal title={dialogTitle} width={520} onClose={() => { if (!saving) onClose(); }}
      footer={<>
        <button type="button" className="ghost-button" disabled={saving} onClick={onClose}>{t("取消")}</button>
        <button type="submit" form={formId} className="primary-button"
          disabled={saving || !title.trim() || !prompt.trim() || !timing || invalidScope}>
          {saving ? t("保存中…") : t("保存")}
        </button>
      </>}>
      <form className="routine-form" id={formId} onSubmit={(event) => { event.preventDefault(); void save(); }}>
        <p className="settings-row-meta">
          {todoId ? t("跟进仅执行一次，沿用这条 Todo 的小组和工作区。") : t("每次执行都会创建一条新 Todo。")}
        </p>
        <div>
          <label className="field-label" htmlFor={`${formId}-title`}>{t("标题")}</label>
          <input id={`${formId}-title`} className="text-input" autoFocus required value={title}
            disabled={saving} onChange={(event) => setTitle(event.currentTarget.value)} />
        </div>
        <div>
          <label className="field-label" htmlFor={`${formId}-prompt`}>{t(todoId ? "复查要求" : "执行内容")}</label>
          <textarea id={`${formId}-prompt`} className="textarea" rows={3} required value={prompt} disabled={saving}
            placeholder={t(todoId ? "到时要复查什么？" : "每次需要 Agent 做什么？")}
            onChange={(event) => setPrompt(event.currentTarget.value)} />
        </div>
        <div className="row-2">
          <ScheduleTimeField label={t(todoId ? "跟进时间" : "首次执行时间")} value={first} onChange={setFirst}
            invalid={!timing} disabled={saving} />
          {!todoId ? (
            <div>
              <label className="field-label" htmlFor={`${formId}-cadence`}>{t("重复")}</label>
              <ChoiceSelect id={`${formId}-cadence`} value={cadence} disabled={saving}
                options={(["once", "daily", "weekly"] as const).map((value) => ({ value, label: t(cadenceLabel[value]) }))}
                onChange={setCadence} />
            </div>
          ) : null}
        </div>
        {!todoId ? (
          <div className="row-2">
            <div>
              <label className="field-label" htmlFor={`${formId}-group`}>{t("小组（可选）")}</label>
              <ChoiceSelect id={`${formId}-group`} value={groupId} onChange={setGroupId} disabled={saving}
                options={[
                  { value: "", label: t("未指定") },
                  ...(groupId && !group ? [{ value: groupId, label: t("当前小组不可用"), disabled: true }] : []),
                  ...groups.map((entry) => ({ value: entry.id, label: entry.name,
                    disabled: Boolean(workspaceId && entry.allowedWorkspaceIds.length && !entry.allowedWorkspaceIds.includes(workspaceId)) })),
                ]} />
            </div>
            <div>
              <label className="field-label" htmlFor={`${formId}-workspace`}>{t("工作区（可选）")}</label>
              <ChoiceSelect id={`${formId}-workspace`} value={workspaceId} onChange={setWorkspaceId} disabled={saving}
                options={[
                  { value: "", label: t("未指定") },
                  ...(workspaceId && !workspace ? [{ value: workspaceId, label: t("当前不可用"), disabled: true }] : []),
                  ...workspaces.map((entry) => ({ value: entry.id, label: entry.name,
                    disabled: Boolean(group?.allowedWorkspaceIds.length && !group.allowedWorkspaceIds.includes(entry.id)) })),
                ]} />
            </div>
          </div>
        ) : null}
        {invalidScope ? <div className="step-sub">{t("请选择可用的小组和工作区组合。")}</div> : null}
      </form>
    </Modal>
  );
}
