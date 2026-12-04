import { useState } from "react";
import { t } from "../lib/i18n";
import type { CreateProjectParams, Project, UpdateProjectParams, Workspace } from "../protocol";
import { useApp } from "../state";
import { ChoiceSelect } from "./ChoiceControls";
import { Modal } from "./ui";

export function PersonalProjectDialog({ project, onClose, onSaved }: {
  project?: Project;
  onClose: () => void;
  onSaved: (project: Project) => void;
}) {
  const { bootstrap, connection, rpc, refresh } = useApp();
  const [name, setName] = useState(project?.name ?? "");
  const [workspaceId, setWorkspaceId] = useState(project?.workspaceId ?? "");
  const [groupId, setGroupId] = useState(project?.defaultGroupId ?? "");
  const [busy, setBusy] = useState(false);
  const workspaces = bootstrap?.workspaces ?? [];
  const groups = bootstrap?.groups ?? [];
  const allowed = (group: (typeof groups)[number], id: string) =>
    !id || !group.allowedWorkspaceIds.length || group.allowedWorkspaceIds.includes(id);
  const disabled = busy || connection !== "online";
  const formId = "personal-project-form";

  function selectWorkspace(id: string) {
    setWorkspaceId(id);
    const group = groups.find((entry) => entry.id === groupId);
    if (group && !allowed(group, id)) setGroupId("");
  }

  async function addDirectory() {
    if (disabled) return;
    setBusy(true);
    try {
      const path = await window.agenta?.pickDirectory?.();
      if (!path) return;
      const workspace = await rpc<Workspace>("workspace.add", { path, name: null });
      selectWorkspace(workspace.id);
      await refresh();
    } catch {
      // The RPC layer reports the error.
    } finally {
      setBusy(false);
    }
  }

  async function save(archived?: boolean) {
    if (disabled || !name.trim()) return;
    setBusy(true);
    try {
      const createParams: CreateProjectParams = { name: name.trim() };
      const updateParams: UpdateProjectParams | undefined = project && (archived === undefined
        ? { id: project.id, ...createParams, workspaceId: workspaceId || null, defaultGroupId: groupId || null }
        : { id: project.id, archived });
      const saved = updateParams
        ? await rpc<Project>("project.update", updateParams)
        : await rpc<Project>("project.create", createParams);
      await refresh().catch(() => {});
      onSaved(saved);
    } catch {
      // Keep the form available for retry.
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal title={t(project ? "项目设置" : "新建个人项目")} width={440}
      initialFocus="input" onClose={() => { if (!busy) onClose(); }}
      footer={<>
        {project && !project.isDefault ? (
          <button type="button" className="ghost-button" disabled={disabled}
            onClick={() => void save(!project.archived)}>
            {t(project.archived ? "恢复项目" : "归档项目")}
          </button>
        ) : null}
        <button type="button" className="ghost-button" disabled={busy} onClick={onClose}>{t("取消")}</button>
        <button type="submit" form={formId} className="primary-button" disabled={disabled || !name.trim()}>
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
            disabled={disabled} onChange={(event) => setName(event.target.value)} />
        </div>
        {project ? <>
          <div>
            <label htmlFor="personal-project-directory" className="field-label">{t("执行目录")}</label>
            <ChoiceSelect id="personal-project-directory" value={workspaceId} disabled={disabled}
              options={[
                { value: "", label: t("未设置") },
                ...(workspaceId && !workspaces.some((entry) => entry.id === workspaceId)
                  ? [{ value: workspaceId, label: t("当前工作区不可用"), disabled: true }] : []),
                ...workspaces.map((entry) => ({ value: entry.id, label: entry.name, description: entry.path })),
              ]} onChange={selectWorkspace} />
            {window.agenta?.pickDirectory ? (
              <button type="button" className="ghost-button" disabled={disabled} onClick={() => void addDirectory()}>
                {t("添加执行目录")}
              </button>
            ) : null}
          </div>
          <div>
            <label htmlFor="personal-project-group" className="field-label">{t("默认小组")}</label>
            <ChoiceSelect id="personal-project-group" value={groupId} disabled={disabled}
              options={[
                { value: "", label: t("未分配") },
                ...(groupId && !groups.some((entry) => entry.id === groupId)
                  ? [{ value: groupId, label: t("当前小组不可用"), disabled: true }] : []),
                ...groups.map((entry) => ({ value: entry.id, label: entry.name, disabled: !allowed(entry, workspaceId) })),
              ]} onChange={setGroupId} />
          </div>
        </> : null}
      </form>
    </Modal>
  );
}
