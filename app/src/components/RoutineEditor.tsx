import { useId, useState } from "react";
import type { Routine, SaveRoutineParams, Todo } from "../protocol";
import { useApp } from "../state";
import { dateTime, groupAllowsWorkspace, groupIsWorkspaceRestricted } from "../lib/format";
import { t } from "../lib/i18n";
import { cadenceLabel, deviceTimeZone, inOneHour, localDateTimeInput, routineScopeError, routineTiming, type ScheduleTimeError } from "../lib/schedule";
import { summarizeTodoTitle } from "../lib/todos";
import { useAddWorkspace } from "../lib/useAddWorkspace";
import { AddDirectoryIcon, GroupBadge, UnsetIcon, WorkspaceBadge } from "./choiceIcons";
import { ChoiceSelect } from "./ChoiceControls";
import { ScheduleTimeField } from "./ScheduleTimeField";
import { routineErrorText } from "./routineText";
import { Modal } from "./ui";
import "./RoutineEditor.css";

const suggestedZones = Intl.supportedValuesOf("timeZone");
const editableFields = ["title", "prompt", "firstRunAt", "timezone", "cadence", "todoId", "groupId", "workspaceId"] as const;

function timeErrorText(error: ScheduleTimeError): string {
  switch (error) {
    case "zone": return t("请输入有效的 IANA 时区，例如 Asia/Shanghai。");
    case "invalid": return t("请选择有效的日期和时间。");
    case "gap": return t("时钟调整跳过了这个时间，请选择其他时间。");
    case "past": return t("首次执行时间须晚于现在");
  }
}

export function RoutineEditor({ routine, todo, reschedule = false, onClose }: {
  routine?: Routine;
  todo?: Todo;
  reschedule?: boolean;
  onClose: () => void;
}) {
  const { bootstrap, rpc, toast } = useApp();
  const { canAddDirectory, addingDirectory, addWorkspace, mergeWorkspaces } = useAddWorkspace();
  const formId = useId();
  const todoId = routine?.todoId ?? todo?.id ?? null;
  const target = todo ?? bootstrap?.todos.find((entry) => entry.id === todoId);
  const [title, setTitle] = useState(routine?.title ?? (todo ? summarizeTodoTitle(todo.title) : ""));
  const [prompt, setPrompt] = useState(routine?.prompt ?? "");
  const [localZone] = useState(deviceTimeZone);
  const [first, setFirst] = useState(() => {
    if (reschedule) return "";
    return routine ? localDateTimeInput(new Date(routine.firstRunAt), routine.timezone) : inOneHour(localZone);
  });
  const [timezone, setTimezone] = useState(routine?.timezone ?? localZone);
  const [cadence, setCadence] = useState<Routine["cadence"]>(todoId ? "once" : routine?.cadence ?? "once");
  const [groupId, setGroupId] = useState(routine?.groupId ?? "");
  const [workspaceId, setWorkspaceId] = useState(routine?.workspaceId ?? "");
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const timing = routineTiming(first, timezone, cadence, routine);
  const timeError = "error" in timing ? timing.error : undefined;
  const devicePreview = "firstRunAt" in timing && timing.timezone !== localZone ? dateTime(timing.firstRunAt) : null;
  const timeHint = "firstRunAt" in timing && timing.ambiguous
    ? t("时钟回拨会重复这个时间，将采用第一次。")
    : devicePreview ? `${t("设备时间")} · ${devicePreview}`
      : t("按所选时区计算。");
  const groups = bootstrap?.groups ?? [];
  const workspaces = mergeWorkspaces(bootstrap?.workspaces ?? []);
  const group = groups.find((entry) => entry.id === groupId);
  const workspace = workspaces.find((entry) => entry.id === workspaceId);
  const scopeError = !todoId && routineScopeError(groupId || null, workspaceId || null, group, workspace);
  const current = routine && bootstrap?.routines.find((entry) => entry.id === routine.id);
  const closedTodo = target?.status === "done" || target?.status === "archived";
  const editError = routine && !current ? t("定时任务不存在")
    : routine && current && editableFields.some((field) => routine[field] !== current[field])
      ? t("此日程已更新。请复制要保留的改动，然后关闭并重新打开编辑。")
      : todoId && !target ? t("目标 Todo 已删除")
        : closedTodo ? t("重新打开这条 Todo 后即可添加跟进。") : null;
  const dialogTitle = reschedule ? t("重新安排") : todoId
    ? (routine ? t("编辑定时跟进") : t("添加定时跟进"))
    : (routine ? t("编辑例行任务") : t("新建例行任务"));

  async function save() {
    if (saving || !title.trim() || !prompt.trim() || scopeError || editError) return;
    const schedule = routineTiming(first, timezone, cadence, routine);
    if ("error" in schedule) {
      setSaveError(timeErrorText(schedule.error));
      return;
    }
    setSaveError(null);
    setSaving(true);
    try {
      const saved = await rpc<Routine>("routine.save", {
        id: routine?.id ?? null, title: title.trim(), prompt: prompt.trim(), cadence, todoId,
        firstRunAt: schedule.firstRunAt, timezone: schedule.timezone,
        ...(todoId ? {} : { groupId: groupId || null, workspaceId: workspaceId || null }),
      } satisfies SaveRoutineParams);
      toast(reschedule && !saved.enabled
        ? t("新时间已保存。选择「启用任务」恢复日程。")
        : t(todoId ? "定时跟进已保存" : "例行任务已保存"), "success");
      onClose();
    } catch (cause) {
      setSaveError(routineErrorText(cause instanceof Error ? cause.message : String(cause)));
    } finally {
      setSaving(false);
    }
  }

  return (
    <Modal title={dialogTitle} width={520} onClose={() => { if (!saving) onClose(); }}
      footer={<>
        <button type="button" className="ghost-button" disabled={saving} onClick={onClose}>{t("取消")}</button>
        <button type="submit" form={formId} className="primary-button"
          disabled={saving || !title.trim() || !prompt.trim() || Boolean(timeError || scopeError || editError)}>
          {saving ? t("保存中…") : t("保存")}
        </button>
      </>}>
      <form className="routine-form" id={formId} onChange={() => setSaveError(null)}
        onSubmit={(event) => { event.preventDefault(); void save(); }}>
        <p className="settings-row-meta">
          {todoId ? t("跟进仅执行一次，沿用这条 Todo 的小组和工作区。") : t("每次执行都会创建一条新 Todo。")}
        </p>
        <div>
          <label className="field-label" htmlFor={`${formId}-title`}>{t("标题")}</label>
          <input id={`${formId}-title`} className="text-input" autoFocus={!reschedule} required value={title}
            disabled={saving} onChange={(event) => setTitle(event.currentTarget.value)} />
        </div>
        <div>
          <label className="field-label" htmlFor={`${formId}-prompt`}>{t(todoId ? "复查要求" : "执行内容")}</label>
          <textarea id={`${formId}-prompt`} className="textarea" rows={3} required value={prompt} disabled={saving}
            placeholder={t(todoId ? "到时要复查什么？" : "每次需要 Agent 做什么？")}
            onChange={(event) => setPrompt(event.currentTarget.value)} />
        </div>
        <div className="routine-form-fields">
          <ScheduleTimeField label={t(todoId ? "跟进时间" : "首次执行时间")} value={first} onChange={setFirst}
            hint={timeHint} autoFocus={reschedule} disabled={saving}
            error={timeError && timeError !== "zone" && (first || !reschedule) ? timeErrorText(timeError) : undefined} />
          <div>
            <label className="field-label" htmlFor={`${formId}-timezone`}>{t("时区")}</label>
            <input id={`${formId}-timezone`} className="text-input" list={`${formId}-zones`} value={timezone}
              spellCheck={false} autoComplete="off" autoCapitalize="none" disabled={saving} required
              aria-invalid={timeError === "zone"} aria-describedby={timeError === "zone" ? `${formId}-zone-error` : undefined}
              onChange={(event) => setTimezone(event.currentTarget.value)} />
            <datalist id={`${formId}-zones`}>
              {[...new Set([localZone, "UTC", ...suggestedZones])].map((zone) => <option key={zone} value={zone} />)}
            </datalist>
            {timeError === "zone" ? <div className="step-sub routine-error" id={`${formId}-zone-error`} role="alert">
              {timeErrorText(timeError)}
            </div> : null}
          </div>
        </div>
        {reschedule ? <p className="settings-row-meta">{routine?.lastRunAt
          ? t("保存后将启用新日程。")
          : t("保存新时间后，选择「启用任务」恢复日程。")}
        </p> : null}
        {!todoId ? (
          <div className="routine-form-fields routine-assignment-fields">
            <div>
              <label className="field-label" htmlFor={`${formId}-cadence`}>{t("重复")}</label>
              <ChoiceSelect id={`${formId}-cadence`} value={cadence} disabled={saving}
                options={(["once", "daily", "weekly"] as const).map((value) => ({ value, label: t(cadenceLabel[value]) }))}
                onChange={setCadence} />
            </div>
            <div>
              <label className="field-label" htmlFor={`${formId}-group`}>{t("小组（可选）")}</label>
              <ChoiceSelect id={`${formId}-group`} value={groupId} onChange={setGroupId} disabled={saving}
                options={[
                  { value: "", label: t("未指定"), icon: <UnsetIcon /> },
                  ...(groupId && !group ? [{ value: groupId, label: t("当前小组不可用"), disabled: true }] : []),
                  ...groups.map((entry) => ({
                    value: entry.id,
                    label: entry.name,
                    icon: <GroupBadge emoji={entry.emoji} />,
                    disabled: Boolean(workspaceId && !groupAllowsWorkspace(entry, workspaceId)),
                  })),
                ]} />
            </div>
            <div>
              <label className="field-label" htmlFor={`${formId}-workspace`}>{t("工作区（可选）")}</label>
              <ChoiceSelect id={`${formId}-workspace`} value={workspaceId} onChange={setWorkspaceId}
                disabled={saving || addingDirectory}
                actions={canAddDirectory && !groupIsWorkspaceRestricted(group) ? [{
                  id: "add-directory",
                  label: t("添加执行目录…"),
                  icon: <AddDirectoryIcon />,
                  disabled: saving || addingDirectory,
                  onSelect: () => void addWorkspace((added) => setWorkspaceId(added.id)),
                }] : undefined}
                options={[
                  { value: "", label: t("未指定"), icon: <UnsetIcon /> },
                  ...(workspaceId && !workspace ? [{ value: workspaceId, label: t("当前不可用"), disabled: true }] : []),
                  ...workspaces.map((entry) => ({
                    value: entry.id,
                    label: entry.name,
                    detail: entry.path,
                    icon: <WorkspaceBadge name={entry.name} />,
                    disabled: Boolean(group && !groupAllowsWorkspace(group, entry.id)),
                  })),
                ]} />
            </div>
          </div>
        ) : null}
        {scopeError ? <div className="step-sub routine-error" role="alert">{t(scopeError)}</div> : null}
        {editError && !saving ? <p className="routine-error" role="alert">{editError}</p> : null}
        {saveError ? <p className="routine-error" role="alert">
          {t("保存失败。")} {saveError}
        </p> : null}
      </form>
    </Modal>
  );
}
