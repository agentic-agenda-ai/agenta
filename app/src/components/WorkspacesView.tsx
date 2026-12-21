import { useRef, useState } from "react";
import { groupAllowsWorkspace } from "../lib/format";
import { t } from "../lib/i18n";
import { activeGroups, groupOptionLabel } from "../lib/entityLifecycle";
import type { SetWorkspaceDefaultGroupParams, Workspace } from "../protocol";
import { useApp } from "../state";
import { GroupBadge, UnsetIcon } from "./choiceIcons";
import { ChoiceSelect } from "./ChoiceControls";
import { SettingsEntityPanel, SettingsPage } from "./SettingsPage";

function workspaceKind(workspace: Workspace) {
  return t(workspace.kind === "repo" ? "Git 仓库" : "普通目录");
}

export function WorkspacesView({ initialWorkspaceId }: { initialWorkspaceId?: string }) {
  const { bootstrap, connection, rpc, refresh, toast } = useApp();
  const projectNavigation = bootstrap?.projects !== undefined;
  const workspaces = bootstrap?.workspaces ?? [];
  const [selectedId, setSelectedId] = useState(initialWorkspaceId);
  const [saving, setSaving] = useState(false);
  const inFlight = useRef(false);
  const online = connection === "online";
  const canWrite = !saving && online;
  const selected = workspaces.find((workspace) => workspace.id === selectedId) ?? workspaces[0];
  const linkedProjects = bootstrap?.projects?.filter((project) => project.workspaceId === selected?.id) ?? [];
  const groupId = selected?.defaultGroupId ?? "";
  const allGroups = bootstrap?.groups ?? [];
  const currentGroup = allGroups.find((group) => group.id === groupId);
  const groups = activeGroups(allGroups).filter((group) =>
    !selected || groupAllowsWorkspace(group, selected.id),
  );

  async function changeWorkspace(action: () => Promise<void>) {
    if (!canWrite || inFlight.current) return;
    inFlight.current = true;
    setSaving(true);
    try {
      await action();
    } catch {
      // The RPC surfaces write errors.
    } finally {
      inFlight.current = false;
      setSaving(false);
    }
  }

  async function writeWorkspace<T>(method: string, params: unknown, message: string) {
    const result = await rpc<T>(method, params);
    toast(message, "success");
    void refresh().catch(() => {});
    return result;
  }

  function addWorkspace() {
    return changeWorkspace(async () => {
      const directory = await window.agenta?.pickDirectory?.();
      if (!directory) return;
      const workspace = await writeWorkspace<Workspace>("workspace.add", { path: directory, name: null }, t("工作区已添加"));
      setSelectedId(workspace.id);
    });
  }

  function setDefaultGroup(workspaceId: string, nextGroupId: string) {
    const params: SetWorkspaceDefaultGroupParams = { workspaceId, groupId: nextGroupId || null };
    return changeWorkspace(async () => {
      await writeWorkspace("workspace.setDefaultGroup", params, t("工作区默认小组已保存"));
    });
  }

  async function removeWorkspace(workspace: Workspace) {
    if (bootstrap?.sessions.some((session) => session.workspaceId === workspace.id && session.status !== "archived")) {
      toast(t("这个工作区还有未归档会话，先归档后再移除"), "error");
      return;
    }
    const warning = t("移除工作区「{0}」？归档会话的 worktree 会一并清理，未归档会话需要先归档。", workspace.name);
    const impact = linkedProjects.length ? t("以下项目会失去此执行目录：{0}", linkedProjects.map((project) => project.name).join(", ")) : "";
    if (!window.confirm(impact ? warning + "\n\n" + impact : warning)) return;
    const index = workspaces.findIndex((entry) => entry.id === workspace.id);
    await changeWorkspace(async () => {
      await writeWorkspace("workspace.remove", { id: workspace.id }, t("工作区已移除"));
      setSelectedId((current) => current && current !== workspace.id ? current
        : (workspaces[index + 1] ?? workspaces[index - 1])?.id);
    });
  }

  return (
    <SettingsPage
      wide
      title={t(projectNavigation ? "执行目录" : "工作区")}
      subtitle={t("管理 Git 仓库和普通目录。")}
      action={window.agenta?.pickDirectory && (
        <button className="primary-button" type="button" disabled={!canWrite} onClick={() => void addWorkspace()}>{t(projectNavigation ? "添加执行目录" : "＋ 添加工作区")}</button>
      )}
    >
      {!online ? <p className="settings-row-meta" role="status">{t("连接恢复后可修改执行目录。")}</p> : null}
      {selected ? (
        <SettingsEntityPanel
          listLabel={t(projectNavigation ? "执行目录列表" : "工作区列表")}
          items={workspaces.map((workspace) => ({
            id: workspace.id,
            name: workspace.name,
            subtitle: workspace.path,
            icon: <span className="side-icon" data-icon="folder" />,
          }))}
          selectedId={selected.id}
          onSelect={setSelectedId}
          title={selected.name}
          subtitle={workspaceKind(selected)}
          action={window.agenta?.openPath ? (
            <button className="ghost-button" type="button" onClick={() => void window.agenta?.openPath?.(selected.path)}>{t("打开目录")}</button>
          ) : null}
          footer={<button className="settings-entity-delete" type="button" disabled={!canWrite} onClick={() => void removeWorkspace(selected)}>{t(projectNavigation ? "移除执行目录" : "移除工作区")}</button>}
        >
          <div className="settings-entity-block">
            <dl className="settings-data">
              <dt>{t("路径")}</dt>
              <dd><code>{selected.path}</code></dd>
              {linkedProjects.length ? <>
                <dt>{t("关联项目")}</dt>
                <dd>{linkedProjects.map((project) => project.name).join(", ")}</dd>
              </> : null}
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
              disabled={!canWrite}
              options={[
                { value: "", label: t("未设置"), icon: <UnsetIcon /> },
                ...(groupId && (!currentGroup || currentGroup.archived)
                  ? [{
                      value: groupId,
                      label: currentGroup ? groupOptionLabel(currentGroup) : t("当前小组不可用"),
                      disabled: true,
                    }]
                  : []),
                ...groups.map((group) => ({
                  value: group.id,
                  label: group.name,
                  icon: <GroupBadge emoji={group.emoji} />,
                })),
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
