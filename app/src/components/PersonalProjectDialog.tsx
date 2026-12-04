import { useRef, useState, type RefObject } from "react";
import { t } from "../lib/i18n";
import type { CreateProjectParams, Project, UpdateProjectParams, Workspace } from "../protocol";
import { useApp } from "../state";
import { ChoiceSelect } from "./ChoiceControls";
import { Modal } from "./ui";

export function PersonalProjectDialog({ project, returnFocus, onClose, onSaved }: {
  project?: Project;
  returnFocus: RefObject<HTMLButtonElement | null>;
  onClose: () => void;
  onSaved: (project: Project) => void;
}) {
  const { bootstrap, connection, rpc, refresh } = useApp();
  const [name, setName] = useState(project?.name ?? "");
  const [workspaceId, setWorkspaceId] = useState(project?.workspaceId ?? "");
  const [groupId, setGroupId] = useState(project?.defaultGroupId ?? "");
  // Keep the opening snapshot for patch generation while live choices can refresh.
  const [original] = useState(project);
  const [addedWorkspace, setAddedWorkspace] = useState<Workspace>();
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const registered = bootstrap?.workspaces ?? [];
  const workspaces = addedWorkspace && !registered.some((entry) => entry.id === addedWorkspace.id)
    ? [...registered, addedWorkspace] : registered;
  const groups = bootstrap?.groups ?? [];
  const allowed = (group: (typeof groups)[number], id: string) =>
    !id || !group.allowedWorkspaceIds.length || group.allowedWorkspaceIds.includes(id);
  const disabled = busy || connection !== "online";
  const workspaceChanged = workspaceId !== (original?.workspaceId ?? "");
  const groupChanged = groupId !== (original?.defaultGroupId ?? "");
  const bindingsChanged = workspaceChanged || groupChanged;
  const directory = workspaces.find((entry) => entry.id === workspaceId);
  const group = groups.find((entry) => entry.id === groupId);
  const bindingError = workspaceId && !directory ? "当前工作区不可用"
    : groupId && !group ? "当前小组不可用"
    : group && !allowed(group, workspaceId) ? "小组无权访问此工作区" : undefined;
  const canSave = !disabled && !!name.trim() && !(bindingsChanged && bindingError);
  const formId = "personal-project-form";

  function selectWorkspace(id: string) {
    setWorkspaceId(id);
    const group = groups.find((entry) => entry.id === groupId);
    if (group && !allowed(group, id)) setGroupId("");
  }

  async function addDirectory() {
    if (disabled || inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    try {
      const path = await window.agenta?.pickDirectory?.();
      if (!path) return;
      const workspace = await rpc<Workspace>("workspace.add", { path, name: null });
      setAddedWorkspace(workspace);
      selectWorkspace(workspace.id);
      void refresh().catch(() => {});
    } catch {
      // The RPC layer reports the error.
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }

  async function save(archived?: boolean) {
    if (disabled || inFlight.current || (archived === undefined && !canSave)) return;
    inFlight.current = true;
    setBusy(true);
    try {
      const createParams: CreateProjectParams = {
        name: name.trim(),
        ...(workspaceId ? { workspaceId } : {}),
        ...(groupId ? { defaultGroupId: groupId } : {}),
      };
      const updateParams: UpdateProjectParams | undefined = project && (archived === undefined
        ? {
          id: project.id,
          ...(name.trim() !== original?.name ? { name: name.trim() } : {}),
          ...(workspaceChanged ? { workspaceId: workspaceId || null } : {}),
          ...(groupChanged ? { defaultGroupId: groupId || null } : {}),
        }
        : { id: project.id, archived });
      const saved = updateParams
        ? await rpc<Project>("project.update", updateParams)
        : await rpc<Project>("project.create", createParams);
      onSaved(saved);
      void refresh().catch(() => {});
    } catch {
      // Keep the form available for retry.
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }

  return (
    <Modal title={t(project ? "项目设置" : "新建个人项目")} width={440}
      initialFocus="input" returnFocus={returnFocus} onClose={() => { if (!inFlight.current) onClose(); }}
      footer={<>
        {project && !project.isDefault ? (
          <button type="button" className="ghost-button" disabled={disabled}
            onClick={() => void save(!project.archived)}>
            {t(project.archived ? "恢复项目" : "归档项目")}
          </button>
        ) : null}
        <button type="button" className="ghost-button" disabled={busy} onClick={onClose}>{t("取消")}</button>
        <button type="submit" form={formId} className="primary-button" disabled={!canSave}>
          {t(project ? "保存" : "创建项目")}
        </button>
      </>}>
      <form id={formId} className="personal-project-form" onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}>
        <div>
          <label htmlFor="personal-project-name" className="field-label">{t("项目名称")}</label>
          <input id="personal-project-name" className="text-input" value={name} required
            disabled={busy} onChange={(event) => setName(event.target.value)} />
        </div>
        <div>
          <label htmlFor="personal-project-directory" className="field-label">{t("执行目录")}</label>
          <ChoiceSelect id="personal-project-directory" value={workspaceId} disabled={busy}
            aria-describedby="personal-project-directory-hint"
            options={[
              { value: "", label: t("未设置") },
              ...(workspaceId && !directory
                ? [{ value: workspaceId, label: t("当前工作区不可用"), disabled: true }] : []),
              ...workspaces.map((entry) => ({ value: entry.id, label: `${entry.name} · ${entry.path}` })),
            ]} onChange={selectWorkspace} />
          <p className="settings-row-meta" id="personal-project-directory-hint">
            {directory?.path ?? (!workspaceId ? t("未关联目录，开工时使用临时目录。") : t("当前工作区不可用"))}
          </p>
          {window.agenta?.pickDirectory ? (
            <button type="button" className="ghost-button" disabled={disabled} onClick={() => void addDirectory()}>
              {t("添加执行目录")}
            </button>
          ) : null}
        </div>
        <div>
          <label htmlFor="personal-project-group" className="field-label">{t("默认小组")}</label>
          <ChoiceSelect id="personal-project-group" value={groupId} disabled={busy}
            options={[
              { value: "", label: t("未分配") },
              ...(groupId && !groups.some((entry) => entry.id === groupId)
                ? [{ value: groupId, label: t("当前小组不可用"), disabled: true }] : []),
              ...groups.map((entry) => ({ value: entry.id, label: entry.name, disabled: !allowed(entry, workspaceId) })),
            ]} onChange={setGroupId} />
        </div>
        {bindingError ? <p className="settings-row-meta" role="status">{t(bindingError)}</p> : null}
        {connection !== "online" ? (
          <p className="settings-row-meta" role="status">{t("连接恢复后可保存项目设置。")}</p>
        ) : null}
      </form>
    </Modal>
  );
}
