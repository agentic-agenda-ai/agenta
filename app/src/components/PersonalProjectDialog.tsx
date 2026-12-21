import { useRef, useState, type RefObject } from "react";
import { groupAllowsWorkspace, runtimeLabel } from "../lib/format";
import { t } from "../lib/i18n";
import { activeAgents, activeGroups, agentOptionLabel, groupOptionLabel } from "../lib/entityLifecycle";
import { useAddWorkspace } from "../lib/useAddWorkspace";
import type { CreateProjectParams, Project, SessionCheckoutMode, UpdateProjectParams } from "../protocol";
import { useApp } from "../state";
import { AgentFormModal } from "./AgentsView";
import { AddAgentIcon, AddDirectoryIcon, AddGroupIcon, AgentBadge, GroupBadge, UnsetIcon, WorkspaceBadge } from "./choiceIcons";
import { ChoiceSelect } from "./ChoiceControls";
import { GroupFormModal } from "./GroupsView";
import { Modal } from "./ui";

export function PersonalProjectDialog({ project, returnFocus, onClose, onSaved }: {
  project?: Project;
  returnFocus: RefObject<HTMLButtonElement | null>;
  onClose: () => void;
  onSaved: (project: Project) => void;
}) {
  const { bootstrap, connection, rpc, refresh, toast } = useApp();
  const { canAddDirectory, addingDirectory, addWorkspace, mergeWorkspaces } = useAddWorkspace();
  const [name, setName] = useState(project?.name ?? "");
  const [workspaceId, setWorkspaceId] = useState(project?.workspaceId ?? "");
  const [defaultCheckoutMode, setDefaultCheckoutMode] = useState<SessionCheckoutMode | "">(
    project?.defaultCheckoutMode ?? "",
  );
  const [target, setTarget] = useState(
    project?.defaultGroupId
      ? project.defaultGroupId
      : project?.defaultAgentId
        ? `agent:${project.defaultAgentId}`
        : "",
  );
  // Keep the opening snapshot for patch generation while live choices can refresh.
  const [original] = useState(project);
  const [creatingTarget, setCreatingTarget] = useState<"group" | "agent" | null>(null);
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const workspaces = mergeWorkspaces(bootstrap?.workspaces ?? []);
  const groups = bootstrap?.groups ?? [];
  const agents = bootstrap?.agents ?? [];
  const activeGroupList = activeGroups(groups);
  const activeAgentList = activeAgents(agents);
  const memberships = bootstrap?.memberships ?? [];
  const isAgentTarget = target.startsWith("agent:");
  const groupId = isAgentTarget ? "" : target;
  const agentId = isAgentTarget ? target.slice(6) : "";
  const allowed = (group: (typeof groups)[number], id: string) =>
    !id || groupAllowsWorkspace(group, id);
  const disabled = busy || addingDirectory || connection !== "online";
  const workspaceChanged = workspaceId !== (original?.workspaceId ?? "");
  const groupChanged = groupId !== (original?.defaultGroupId ?? "");
  const agentChanged = agentId !== (original?.defaultAgentId ?? "");
  const bindingsChanged = workspaceChanged || groupChanged || agentChanged;
  const directory = workspaces.find((entry) => entry.id === workspaceId);
  const globalDefaultCheckoutMode: SessionCheckoutMode =
    bootstrap?.settings.defaultTodoCheckoutMode ?? "worktree";
  const resolvedCheckoutMode: SessionCheckoutMode | null =
    directory?.kind === "repo" && defaultCheckoutMode ? defaultCheckoutMode : null;
  const checkoutModeChanged =
    resolvedCheckoutMode !== (original?.defaultCheckoutMode ?? null);
  const group = groups.find((entry) => entry.id === groupId);
  const agent = agents.find((entry) => entry.id === agentId);
  const bindingError = workspaceId && !directory ? "当前工作区不可用"
    : groupId && (!group || group.archived) ? (group ? "当前小组已归档" : "当前小组不可用")
    : agentId && (!agent || agent.archived) ? (agent ? "当前 Agent 已归档" : "当前 Agent 不可用")
    : group && !allowed(group, workspaceId) ? "小组无权访问此工作区" : undefined;
  const canSave = !disabled && !!name.trim() && !(bindingsChanged && bindingError);
  const formId = "personal-project-form";

  function selectWorkspace(id: string) {
    setWorkspaceId(id);
    if (workspaces.find((entry) => entry.id === id)?.kind !== "repo") {
      setDefaultCheckoutMode("");
    }
    if (group && !allowed(group, id)) setTarget("");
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
        ...(agentId ? { defaultAgentId: agentId } : {}),
        ...(resolvedCheckoutMode ? { defaultCheckoutMode: resolvedCheckoutMode } : {}),
      };
      const updateParams: UpdateProjectParams | undefined = project && (archived === undefined
        ? {
          id: project.id,
          ...(name.trim() !== original?.name ? { name: name.trim() } : {}),
          ...(workspaceChanged ? { workspaceId: workspaceId || null } : {}),
          ...(groupChanged ? { defaultGroupId: groupId || null } : {}),
          ...(agentChanged ? { defaultAgentId: agentId || null } : {}),
          ...(checkoutModeChanged ? { defaultCheckoutMode: resolvedCheckoutMode } : {}),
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
    <>
      <Modal title={t(project ? "项目设置" : "新建个人项目")} width={560}
        initialFocus="input" returnFocus={returnFocus} onClose={() => { if (!inFlight.current) onClose(); }}
        footer={<>
          {project && !project.isDefault ? (
            <button type="button" className="ghost-button" disabled={disabled}
              onClick={() => void save(!project.archived)}>
              {t(project.archived ? "恢复项目" : "归档项目")}
            </button>
          ) : null}
          <button type="button" className="ghost-button" disabled={busy || addingDirectory} onClick={onClose}>{t("取消")}</button>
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
            <ChoiceSelect id="personal-project-directory" value={workspaceId} disabled={busy || addingDirectory}
              aria-describedby="personal-project-directory-hint"
              actions={canAddDirectory ? [{
                id: "add-directory",
                label: t("添加执行目录…"),
                icon: <AddDirectoryIcon />,
                disabled: disabled,
                onSelect: () => void addWorkspace((workspace) => selectWorkspace(workspace.id)),
              }] : undefined}
              options={[
                { value: "", label: t("未设置"), icon: <UnsetIcon /> },
                ...(workspaceId && !directory
                  ? [{ value: workspaceId, label: t("当前工作区不可用"), disabled: true }] : []),
                ...workspaces.map((entry) => ({
                  value: entry.id,
                  label: entry.name,
                  detail: entry.path,
                  icon: <WorkspaceBadge name={entry.name} />,
                })),
              ]} onChange={selectWorkspace} />
            <p className="settings-row-meta" id="personal-project-directory-hint">
              {directory?.path ?? (!workspaceId ? t("未关联目录，开工时使用临时目录。") : t("当前工作区不可用"))}
            </p>
          </div>
          {directory?.kind === "repo" ? (
            <div>
              <label htmlFor="personal-project-checkout" className="field-label">{t("默认工作目录模式")}</label>
              <ChoiceSelect
                id="personal-project-checkout"
                value={defaultCheckoutMode}
                disabled={busy || addingDirectory}
                aria-describedby="personal-project-checkout-hint"
                options={[
                  {
                    value: "",
                    label: t("跟随全局默认（{0}）", globalDefaultCheckoutMode === "local" ? t("本地目录") : t("独立分支")),
                  },
                  {
                    value: "worktree",
                    label: t("独立分支"),
                    detail: t("从选定基线切出独立 worktree 与 agenta/* 分支"),
                  },
                  {
                    value: "local",
                    label: t("本地目录"),
                    detail: t("直接在主仓库当前目录修改，不新建 worktree 或分支"),
                  },
                ]}
                onChange={(next) => setDefaultCheckoutMode(next as SessionCheckoutMode | "")}
              />
              <p className="settings-row-meta" id="personal-project-checkout-hint">
                {t("该项目下新建 Todo 时会自动带入，仍可按单条 Todo 随时修改。")}
              </p>
            </div>
          ) : null}
          <div>
            <label htmlFor="personal-project-group" className="field-label">{t("默认交给谁")}</label>
            <ChoiceSelect id="personal-project-group" value={target} disabled={busy || addingDirectory}
              aria-describedby="personal-project-group-hint"
              actions={[
                {
                  id: "create-group",
                  label: t("新建小组…"),
                  icon: <AddGroupIcon />,
                  disabled: disabled,
                  onSelect: () => setCreatingTarget("group"),
                },
                {
                  id: "create-agent",
                  label: t("新建 Agent…"),
                  icon: <AddAgentIcon />,
                  disabled: disabled,
                  onSelect: () => setCreatingTarget("agent"),
                },
              ]}
              options={[
                { value: "", label: t("未分配"), icon: <UnsetIcon /> },
                ...(groupId && (!group || group.archived)
                  ? [{ value: groupId, label: group ? groupOptionLabel(group) : t("当前小组不可用"), disabled: true }] : []),
                ...(agentId && (!agent || agent.archived)
                  ? [{ value: `agent:${agentId}`, label: agent ? agentOptionLabel(agent) : t("当前 Agent 不可用"), disabled: true }] : []),
                ...activeGroupList.map((entry) => {
                  const memberCount = memberships.filter((item) => item.groupId === entry.id).length || 1;
                  return {
                    value: entry.id,
                    label: entry.name,
                    detail: memberCount === 1 ? t("1 位成员") : t("{0} 位成员", memberCount),
                    icon: <GroupBadge emoji={entry.emoji} />,
                    section: t("小组"),
                    disabled: !allowed(entry, workspaceId),
                  };
                }),
                ...activeAgentList.map((entry) => ({
                  value: `agent:${entry.id}`,
                  label: entry.name,
                  detail: entry.title || runtimeLabel[entry.runtime],
                  icon: <AgentBadge name={entry.name} color={entry.color} />,
                  section: t("单个 Agent"),
                })),
              ]} onChange={setTarget} />
            <p className="settings-row-meta" id="personal-project-group-hint">
              {t("该项目下新建 Todo 时会自动带入，仍可按单条 Todo 随时修改。")}
            </p>
          </div>
          {bindingError ? <p className="settings-row-meta" role="status">{t(bindingError)}</p> : null}
          {connection !== "online" ? (
            <p className="settings-row-meta" role="status">{t("连接恢复后可保存项目设置。")}</p>
          ) : null}
        </form>
      </Modal>
      {creatingTarget === "group" ? (
        <GroupFormModal
          onClose={() => setCreatingTarget(null)}
          onSaved={async (created) => {
            await refresh();
            if (allowed(created, workspaceId)) setTarget(created.id);
            setCreatingTarget(null);
            toast(t("小组已创建"), "success");
          }}
        />
      ) : creatingTarget === "agent" ? (
        <AgentFormModal
          onClose={() => setCreatingTarget(null)}
          onSaved={async (created) => {
            await refresh();
            setTarget(`agent:${created.id}`);
            setCreatingTarget(null);
            toast(t("Agent 已创建"), "success");
          }}
        />
      ) : null}
    </>
  );
}
