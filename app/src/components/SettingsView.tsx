import { t } from "../lib/i18n";
import { useEffect, useState } from "react";
import type {
  Bootstrap,
  SetWorkspaceDefaultGroupParams,
  UpdateSettingsParams,
  Workspace,
} from "../protocol";
import { useApp } from "../state";
import { runtimeLabel, sourceKindLabel } from "../lib/format";
import { interfaceLanguage } from "../lib/preferences";
import { ChoiceSelect } from "./ChoiceControls";
import { Modal } from "./ui";
import { InterfaceLanguageSetting } from "./InterfaceSettings";
import { SettingsDisclosure, SettingsPage, SettingsStatus } from "./SettingsPage";

type SettingsSection = "general" | "workspaces" | "routing" | "sources";

const sectionHeaders = {
  general: { title: "通用", description: undefined },
  workspaces: { title: "工作区", description: "管理 Git 仓库和普通目录。" },
  routing: { title: "路由规则", description: "配置路由 Agent，查看匹配规则。" },
  sources: { title: "来源", description: "查看飞书和 GitHub 的连接状态。" },
};

function runtimeReady(runtime: Bootstrap["runtimes"][number]) {
  return runtime.available && runtime.adapterReady && (runtime.loggedIn || runtime.kind === "fake");
}

function RuntimeSettings({ runtimes, detecting, onDetect }: {
  runtimes: Bootstrap["runtimes"];
  detecting: boolean;
  onDetect: () => void;
}) {
  return (
    <section aria-labelledby="settings-runtime-title">
      <div className="settings-section-heading">
        <h2 className="settings-section-title" id="settings-runtime-title">{t("运行时")}</h2>
        <button className="ghost-button" type="button" disabled={detecting} onClick={onDetect}>
          {detecting ? t("检测中…") : t("重新检测运行时")}
        </button>
      </div>
      <div className="settings-panel">
        {runtimes.length === 0 ? <p className="settings-empty">{t("暂无运行时信息")}</p> : null}
        {runtimes.map((runtime) => {
          const status = !runtime.available ? "未安装"
            : !runtime.adapterReady ? "待接入"
              : runtime.kind === "fake" ? "可用"
                : runtime.loggedIn ? "已登录" : "未登录";
          const version = runtime.version?.replace(/^codex-cli\s+/, "");
          return (
            <SettingsDisclosure
              key={runtime.kind}
              label={
                <span className="settings-row-info">
                  <strong>{runtimeLabel[runtime.kind]}</strong>
                  <span className="settings-row-meta">
                    {version ? `${version.startsWith("v") ? "" : "v"}${version} · ` : ""}
                    {t("{0} 个模型", runtime.models.length)}
                  </span>
                </span>
              }
              summary={<SettingsStatus tone={!runtime.available ? "off" : runtimeReady(runtime) ? "ok" : "warn"}>{t(status)}</SettingsStatus>}
            >
              <div className="settings-detail-text">{runtime.detail}</div>
              {runtime.path ? (
                <dl className="settings-data">
                  <dt>{t("路径")}</dt>
                  <dd><code>{runtime.path}</code></dd>
                </dl>
              ) : null}
            </SettingsDisclosure>
          );
        })}
      </div>
    </section>
  );
}

export function SettingsView({ section }: { section: SettingsSection }) {
  const { bootstrap, rpc, refresh, toast } = useApp();
  const { title, description } = sectionHeaders[section];
  const settings = bootstrap?.settings;
  const [defaultAgentId, setDefaultAgentId] = useState(settings?.defaultAgentId ?? "");
  const [defaultGroupId, setDefaultGroupId] = useState(settings?.defaultGroupId ?? "");
  const [routerAgentId, setRouterAgentId] = useState(settings?.routerAgentId ?? "");
  const [defaultWorkspaceId, setDefaultWorkspaceId] = useState(settings?.defaultWorkspaceId ?? "");
  const [saving, setSaving] = useState(false);
  const [detecting, setDetecting] = useState(false);
  const [workspaceSaving, setWorkspaceSaving] = useState(false);
  const [confirmReset, setConfirmReset] = useState(false);

  useEffect(() => {
    setDefaultAgentId(settings?.defaultAgentId ?? "");
    setDefaultGroupId(settings?.defaultGroupId ?? "");
    setRouterAgentId(settings?.routerAgentId ?? "");
    setDefaultWorkspaceId(settings?.defaultWorkspaceId ?? "");
  }, [settings]);

  async function saveSettings() {
    setSaving(true);
    try {
      const params: UpdateSettingsParams = {
        defaultAgentId: section === "general" ? defaultAgentId || null : null,
        defaultGroupId: section === "general" ? defaultGroupId || null : null,
        routerAgentId: section === "routing" ? routerAgentId || null : null,
        defaultWorkspaceId: section === "general" ? defaultWorkspaceId || null : null,
        clearDefaultWorkspace: section === "general" && defaultWorkspaceId === "",
        theme: null,
        captureShortcut: null,
      };
      await rpc("settings.update", params);
      await refresh();
      toast(t("设置已保存"), "success");
    } catch {
      // handled by rpc
    } finally {
      setSaving(false);
    }
  }

  async function detectRuntimes() {
    setDetecting(true);
    try {
      const runtimes = await rpc<Bootstrap["runtimes"]>("app.detectRuntimes", {});
      toast(t("检测完成：{0} 个可用", runtimes.filter(runtimeReady).length), "success");
      await refresh();
    } catch {
      // handled by rpc
    } finally {
      setDetecting(false);
    }
  }

  async function changeWorkspace(method: string, params: unknown, message: string) {
    setWorkspaceSaving(true);
    try {
      await rpc(method, params);
      await refresh();
      toast(message, "success");
    } catch {
      // handled by rpc
    } finally {
      setWorkspaceSaving(false);
    }
  }

  async function addWorkspace() {
    const directory = await window.agenta?.pickDirectory();
    if (!directory) return;
    await changeWorkspace("workspace.add", { path: directory, name: null }, t("工作区已添加"));
  }

  async function setWorkspaceDefaultGroup(workspaceId: string, groupId: string) {
    const params: SetWorkspaceDefaultGroupParams = { workspaceId, groupId: groupId || null };
    await changeWorkspace("workspace.setDefaultGroup", params, t("工作区默认小组已保存"));
  }

  async function removeWorkspace(workspace: Workspace) {
    if (bootstrap?.sessions.some(
      (session) => session.workspaceId === workspace.id && session.status !== "archived",
    )) {
      toast(t("这个工作区还有未归档会话，先归档后再移除"), "error");
      return;
    }
    if (
      !window.confirm(
        t("移除工作区「{0}」？归档会话的 worktree 会一并清理，未归档会话需要先归档。", workspace.name),
      )
    ) {
      return;
    }
    await changeWorkspace("workspace.remove", { id: workspace.id }, t("工作区已移除"));
  }

  async function seedDemo() {
    try {
      await rpc("app.seedDemo", {});
      await refresh();
      toast(t("演示数据已载入"), "success");
    } catch {
      // handled by rpc
    }
  }

  async function reset() {
    try {
      await rpc("app.reset", { confirm: true });
      setConfirmReset(false);
      await refresh();
      toast(t("本地数据已重置"), "success");
    } catch {
      // handled by rpc
    }
  }

  return (
    <>
      <SettingsPage
        title={t(title)}
        subtitle={description ? t(description) : undefined}
        action={section === "workspaces" ? (
          <button className="primary-button" disabled={workspaceSaving} onClick={() => void addWorkspace()}>
            {t("＋ 添加工作区")}
          </button>
        ) : undefined}
      >
        {section === "general" ? (
          <>
            <InterfaceLanguageSetting />
            <section aria-labelledby="general-defaults-title">
              <h2 className="settings-section-title" id="general-defaults-title">{t("默认值")}</h2>
              <div className="settings-panel">
                <div className="setting-choice-row">
                  <div className="setting-copy">
                    <div className="field-label" id="settings-default-agent-label">{t("默认 Agent")}</div>
                    <p id="settings-default-agent-help">{t("用于独立会话，启动没有指定 Agent 和小组的 Todo 时也会用到。")}</p>
                  </div>
                  <ChoiceSelect
                    aria-labelledby="settings-default-agent-label"
                    aria-describedby="settings-default-agent-help"
                    value={defaultAgentId}
                    options={(bootstrap?.agents ?? []).map((agent) => ({
                      value: agent.id,
                      label: `${agent.name} · ${agent.title}`,
                    }))}
                    onChange={setDefaultAgentId}
                  />
                </div>
                <div className="setting-choice-row">
                  <div className="setting-copy">
                    <div className="field-label" id="settings-default-group-label">{t("默认小组")}</div>
                    <p id="settings-default-group-help">{t("全局新建 Todo 时预选。工作区和路由可以指定其他小组。")}</p>
                  </div>
                  <ChoiceSelect
                    aria-labelledby="settings-default-group-label"
                    aria-describedby="settings-default-group-help"
                    value={defaultGroupId}
                    options={(bootstrap?.groups ?? []).map((group) => ({
                      value: group.id,
                      label: `${group.emoji} ${group.name}`,
                    }))}
                    onChange={setDefaultGroupId}
                  />
                </div>
                <div className="setting-choice-row">
                  <div className="setting-copy">
                    <div className="field-label" id="settings-default-workspace-label">{t("默认工作区")}</div>
                    <p id="settings-default-workspace-help">{t("未指定执行目录时优先使用。选「临时目录」会为会话单独创建目录。")}</p>
                  </div>
                  <ChoiceSelect
                    aria-labelledby="settings-default-workspace-label"
                    aria-describedby="settings-default-workspace-help"
                    value={defaultWorkspaceId}
                    options={[
                      { value: "", label: t("临时目录") },
                      ...(bootstrap?.workspaces ?? []).map((workspace) => ({
                        value: workspace.id,
                        label: workspace.name,
                      })),
                    ]}
                    onChange={setDefaultWorkspaceId}
                  />
                </div>
                <div className="settings-actions settings-form-actions">
                  <button className="primary-button" disabled={saving} onClick={() => void saveSettings()}>
                    {saving ? t("保存中…") : t("保存默认值")}
                  </button>
                </div>
              </div>
            </section>

            <RuntimeSettings runtimes={bootstrap?.runtimes ?? []} detecting={detecting} onDetect={() => void detectRuntimes()} />
            <div className="settings-panel">
              <SettingsDisclosure label={<strong>{t("本地数据")}</strong>} summary={bootstrap?.appVersion}>
                <dl className="settings-data">
                  <dt>{t("数据目录")}</dt>
                  <dd className="settings-data-path">
                    <code>{bootstrap?.home}</code>
                    <button className="ghost-button" onClick={() => bootstrap && window.agenta?.openPath(bootstrap.home)}>
                      {t("打开")}
                    </button>
                  </dd>
                  <dt>{t("版本")}</dt>
                  <dd>{bootstrap?.appVersion}</dd>
                  <dt>{t("连接")}</dt>
                  <dd>agentad · 127.0.0.1</dd>
                </dl>
                <div className="settings-actions">
                  <button className="ghost-button" onClick={() => void seedDemo()}>{t("载入演示数据")}</button>
                  <button className="ghost-button danger" onClick={() => setConfirmReset(true)}>
                    {t("重置本地数据…")}
                  </button>
                </div>
              </SettingsDisclosure>
            </div>
          </>
        ) : null}

        {section === "workspaces" ? (
          <div className="settings-panel">
            {bootstrap?.workspaces.map((workspace) => {
              const groups = bootstrap.groups.filter(
                (group) => group.allowedWorkspaceIds.length === 0 || group.allowedWorkspaceIds.includes(workspace.id),
              );
              const currentGroupId = workspace.defaultGroupId ?? "";
              const currentGroup = groups.find((group) => group.id === currentGroupId);
              return (
                <SettingsDisclosure
                  key={workspace.id}
                  label={
                    <span className="settings-row-info">
                      <strong>{workspace.name}</strong>
                      <span className="settings-row-meta">{workspace.kind === "repo" ? t("Git 仓库") : t("普通目录")}</span>
                    </span>
                  }
                  summary={t("默认小组 · ") + (currentGroup?.name ?? t(currentGroupId ? "当前小组不可用" : "未设置"))}
                >
                  <dl className="settings-data">
                    <dt>{t("路径")}</dt>
                    <dd><code>{workspace.path}</code></dd>
                    {workspace.defaultBranch ? <><dt>{t("分支")}</dt><dd>{workspace.defaultBranch}</dd></> : null}
                    {workspace.gitRemote ? <><dt>{t("Git 远端")}</dt><dd>{workspace.gitRemote}</dd></> : null}
                  </dl>
                  <label className="setting-choice-row">
                    <span className="field-label">{t("默认小组")}</span>
                    <ChoiceSelect
                      aria-label={t("{0}的默认小组", workspace.name)}
                      value={currentGroupId}
                      disabled={workspaceSaving}
                      options={[
                        { value: "", label: t("未设置") },
                        ...(currentGroupId && !currentGroup
                          ? [{ value: currentGroupId, label: t("当前小组不可用"), disabled: true }]
                          : []),
                        ...groups.map((group) => ({ value: group.id, label: `${group.emoji} ${group.name}` })),
                      ]}
                      onChange={(groupId) => void setWorkspaceDefaultGroup(workspace.id, groupId)}
                    />
                  </label>
                  <div className="settings-actions">
                    <button className="ghost-button danger" disabled={workspaceSaving} onClick={() => void removeWorkspace(workspace)}>
                      {t("移除")}
                    </button>
                  </div>
                </SettingsDisclosure>
              );
            })}
            {!bootstrap?.workspaces.length ? (
              <p className="settings-empty">{t("还没有工作区。添加 Git 仓库或普通目录后，即可把 Todo 关联到该工作区。")}</p>
            ) : null}
          </div>
        ) : null}

        {section === "routing" ? (
          <>
            <section aria-labelledby="settings-router-title">
              <h2 className="settings-section-title" id="settings-router-title">{t("路由 Agent")}</h2>
              <div className="settings-panel">
                <label className="setting-choice-row">
                  <span className="field-label">{t("执行 Agent")}</span>
                  <ChoiceSelect
                    aria-label={t("路由 Agent")}
                    value={routerAgentId}
                    options={(bootstrap?.agents ?? []).map((agent) => ({ value: agent.id, label: agent.name }))}
                    onChange={setRouterAgentId}
                  />
                </label>
                <div className="settings-actions settings-form-actions">
                  <button className="primary-button" disabled={saving} onClick={() => void saveSettings()}>
                    {saving ? t("保存中…") : t("保存路由 Agent")}
                  </button>
                </div>
              </div>
            </section>
            <section aria-labelledby="settings-routing-rules-title">
              <h2 className="settings-section-title" id="settings-routing-rules-title">{t("匹配规则")}</h2>
              <div className="settings-panel">
                {(bootstrap?.router?.rules ?? []).map((rule) => (
                  <SettingsDisclosure
                    key={rule.id}
                    label={
                      <span className="settings-row-info">
                        <strong>{rule.name}</strong>
                        <span className="settings-row-meta">{bootstrap?.groups.find((group) => group.id === rule.groupId)?.name ?? rule.groupId}</span>
                      </span>
                    }
                    summary={<SettingsStatus tone={rule.enabled ? "ok" : "off"}>{t(rule.enabled ? "已启用" : "未启用")}</SettingsStatus>}
                  >
                    <dl className="settings-data">
                      <dt>{t("匹配")}</dt>
                      <dd>{rule.matchKind} · {rule.matchValue}</dd>
                      <dt>{t("优先级")}</dt>
                      <dd>{rule.priority}</dd>
                    </dl>
                  </SettingsDisclosure>
                ))}
                {!bootstrap?.router?.rules.length ? <p className="settings-empty">{t("还没有路由规则")}</p> : null}
              </div>
            </section>
          </>
        ) : null}

        {section === "sources" ? (
          <div className="settings-panel">
            {bootstrap?.sources.map((source) => (
              <SettingsDisclosure
                key={source.id}
                label={
                  <span className="settings-row-info">
                    <strong>{source.name}</strong>
                    <span className="settings-row-meta">{t(sourceKindLabel[source.kind])}</span>
                  </span>
                }
                summary={
                  <SettingsStatus tone={source.running ? "ok" : source.enabled ? "warn" : "off"}>
                    {t(source.running ? "运行中" : source.enabled ? "已配置" : "未启用")}
                  </SettingsStatus>
                }
              >
                <div className="settings-detail-text">{source.detail}</div>
                <div className="settings-row-meta">
                  {t("{0} 条事件", source.eventCount)}
                  {source.lastEventAt
                    ? t(" · 最近 {0}", new Date(source.lastEventAt).toLocaleString(interfaceLanguage()))
                    : t(" · 还没有事件")}
                </div>
              </SettingsDisclosure>
            ))}
            {!bootstrap?.sources.length ? (
              <p className="settings-empty">{t("还没有来源。给 Agent 绑定飞书 Bot，或添加一个 GitHub 仓库。")}</p>
            ) : null}
          </div>
        ) : null}
      </SettingsPage>

      {section === "general" && confirmReset ? (
        <Modal
          title={t("重置本地数据")}
          onClose={() => setConfirmReset(false)}
          footer={
            <>
              <button className="ghost-button" onClick={() => setConfirmReset(false)}>
                {t("取消")}
              </button>
              <button className="primary-button" onClick={() => void reset()}>
                {t("确认重置")}
              </button>
            </>
          }
        >
          <div style={{ lineHeight: 1.65 }}>
            {t("会清空 Agent、小组、Todo、会话和收件箱，并重新进入 onboarding。worktree 目录不会自动删除。")}
          </div>
        </Modal>
      ) : null}
    </>
  );
}
