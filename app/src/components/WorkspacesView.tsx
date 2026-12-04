import { useState } from "react";
import { t } from "../lib/i18n";
import type { SetWorkspaceDefaultGroupParams, Workspace } from "../protocol";
import { useApp } from "../state";
import { ChoiceSelect } from "./ChoiceControls";
import { SettingsEntityPanel, SettingsPage } from "./SettingsPage";

function workspaceKind(workspace: Workspace) {
  return t(workspace.kind === "repo" ? "Git 仓库" : "普通目录");
}

export function WorkspacesView({ initialWorkspaceId }: { initialWorkspaceId?: string }) {
  const { bootstrap, rpc, refresh, toast } = useApp();
  const projectNavigation = bootstrap?.projects !== undefined;
  const workspaces = bootstrap?.workspaces ?? [];
  const [selectedId, setSelectedId] = useState(initialWorkspaceId);
  const [saving, setSaving] = useState(false);
  const selected = workspaces.find((workspace) => workspace.id === selectedId) ?? workspaces[0];
  const groupId = selected?.defaultGroupId ?? "";
  const groups = (bootstrap?.groups ?? []).filter((group) =>
    group.allowedWorkspaceIds.length === 0 || (selected && group.allowedWorkspaceIds.includes(selected.id)),
  );

  async function changeWorkspace<T>(method: string, params: unknown, message: string) {
    setSaving(true);
    try {
      const result = await rpc<T>(method, params);
      await refresh();
      toast(message, "success");
      return result;
    } catch {
      // The RPC surfaces the error.
    } finally {
      setSaving(false);
    }
  }

  async function addWorkspace() {
    const directory = await window.agenta?.pickDirectory?.();
    if (!directory) return;
    const workspace = await changeWorkspace<Workspace>("workspace.add", { path: directory, name: null }, t("工作区已添加"));
    if (workspace) setSelectedId(workspace.id);
  }

  function setDefaultGroup(workspaceId: string, nextGroupId: string) {
    const params: SetWorkspaceDefaultGroupParams = { workspaceId, groupId: nextGroupId || null };
    return changeWorkspace("workspace.setDefaultGroup", params, t("工作区默认小组已保存"));
  }

  async function removeWorkspace(workspace: Workspace) {
    if (bootstrap?.sessions.some((session) => session.workspaceId === workspace.id && session.status !== "archived")) {
      toast(t("这个工作区还有未归档会话，先归档后再移除"), "error");
      return;
    }
    if (!window.confirm(t("移除工作区「{0}」？归档会话的 worktree 会一并清理，未归档会话需要先归档。", workspace.name))) return;
    await changeWorkspace("workspace.remove", { id: workspace.id }, t("工作区已移除"));
  }

  return (
    <SettingsPage
      title={t(projectNavigation ? "执行目录" : "工作区")}
      subtitle={t("管理 Git 仓库和普通目录。")}
      action={window.agenta?.pickDirectory && (
        <button className="primary-button" type="button" disabled={saving} onClick={() => void addWorkspace()}>{t(projectNavigation ? "添加执行目录" : "＋ 添加工作区")}</button>
      )}
    >
      {selected ? (
        <SettingsEntityPanel
          listLabel={t(projectNavigation ? "执行目录列表" : "工作区列表")}
          items={workspaces.map((workspace) => ({
            id: workspace.id,
            name: workspace.name,
            subtitle: workspaceKind(workspace),
            icon: <span className="side-icon" data-icon="folder" />,
          }))}
          selectedId={selected.id}
          onSelect={setSelectedId}
          title={selected.name}
          subtitle={workspaceKind(selected)}
          action={window.agenta?.openPath ? (
            <button className="ghost-button" type="button" onClick={() => void window.agenta?.openPath?.(selected.path)}>{t("打开目录")}</button>
          ) : null}
          footer={<button className="settings-entity-delete" type="button" disabled={saving} onClick={() => void removeWorkspace(selected)}>{t(projectNavigation ? "移除执行目录" : "移除工作区")}</button>}
        >
          <div className="settings-entity-block">
            <dl className="settings-data">
              <dt>{t("路径")}</dt>
              <dd><code>{selected.path}</code></dd>
              {selected.defaultBranch ? <><dt>{t("分支")}</dt><dd>{selected.defaultBranch}</dd></> : null}
              {selected.gitRemote ? <><dt>{t("Git 远端")}</dt><dd>{selected.gitRemote}</dd></> : null}
            </dl>
          </div>
          {!projectNavigation ? <div className="settings-entity-block setting-choice-row">
            <div className="setting-copy">
              <label htmlFor="workspace-default-group">{t("默认小组")}</label>
              <p id="workspace-default-group-help">{t("在这个工作区新建 Todo 时，会预选这个小组。")}</p>
            </div>
            <ChoiceSelect
              id="workspace-default-group"
              aria-describedby="workspace-default-group-help"
              value={groupId}
              disabled={saving}
              options={[
                { value: "", label: t("未设置") },
                ...(groupId && !groups.some((group) => group.id === groupId)
                  ? [{ value: groupId, label: t("当前小组不可用"), disabled: true }]
                  : []),
                ...groups.map((group) => ({ value: group.id, label: `${group.emoji} ${group.name}` })),
              ]}
              onChange={(nextGroupId) => void setDefaultGroup(selected.id, nextGroupId)}
            />
          </div> : null}
        </SettingsEntityPanel>
      ) : (
        <div className="settings-panel">
          <p className="settings-empty">{t(projectNavigation ? "还没有执行目录。添加 Git 仓库或普通目录后，即可在项目设置中使用。"
            : "还没有工作区。添加 Git 仓库或普通目录后，即可把 Todo 关联到该工作区。")}</p>
        </div>
      )}
    </SettingsPage>
  );
}
