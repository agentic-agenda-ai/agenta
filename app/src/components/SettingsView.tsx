import { t } from "../lib/i18n";
import { useEffect, useState } from "react";
import type {
  Bootstrap,
  SetWorkspaceDefaultGroupParams,
  UpdateSettingsParams,
  Workspace,
} from "../protocol";
import { useApp } from "../state";
import { runtimeLabel } from "../lib/format";
import { interfaceLanguage } from "../lib/preferences";
import { ChoiceSelect } from "./ChoiceControls";
import { Modal } from "./ui";
import { InterfaceLanguageSetting } from "./InterfaceSettings";

type SettingsSection = "general" | "workspaces" | "routing" | "sources";

const sectionHeaders = {
  general: { title: "通用" },
  workspaces: { title: "工作区", description: "管理 Git 仓库和普通目录。" },
  routing: { title: "路由", description: "配置路由 Agent，查看匹配规则。" },
  sources: { title: "来源", description: "查看飞书和 GitHub 的连接状态。" },
};

function RuntimeSettings({ runtimes, onDetect }: { runtimes: Bootstrap["runtimes"]; onDetect: () => void }) {
  const ready = runtimes.filter((runtime) =>
    runtime.available && runtime.adapterReady && (runtime.loggedIn || runtime.kind === "fake")
  ).length;

  return (
    <details className="general-settings-disclosure">
      <summary>
        <span>{t("运行时")}</span>
        <span className="general-settings-summary">{t("{0} 个可用", ready)}</span>
      </summary>
      <div className="general-settings-disclosure-body">
        <div className="general-settings-actions">
          <button className="ghost-button" onClick={onDetect}>{t("重新检测运行时")}</button>
        </div>
        <ul className="general-runtime-list">
          {runtimes.map((runtime) => {
            const status = !runtime.available ? "● 未安装"
              : !runtime.adapterReady ? "● 待接入"
                : runtime.kind === "fake" ? "● 可用"
                  : runtime.loggedIn ? "● 已登录" : "● 未登录";
            const tone = !runtime.available ? "off"
              : runtime.adapterReady && (runtime.loggedIn || runtime.kind === "fake") ? "ok" : "warn";
            return (
              <li key={runtime.kind}>
                <div className="general-runtime-heading">
                  <strong>{runtimeLabel[runtime.kind]}</strong>
                  <span className={`status-${tone}`}>{t(status)}</span>
                </div>
                <div className="general-runtime-detail">
                  {runtime.version ? `v${runtime.version.replace(/^codex-cli\s+/, "")} · ` : ""}
                  {runtime.models.length} {" " + t("个模型")}
                  <div>{runtime.detail}</div>
                  {runtime.path ? <code>{runtime.path}</code> : null}
                </div>
              </li>
            );
          })}
        </ul>
      </div>
    </details>
  );
}

export function SettingsView({ section }: { section: SettingsSection }) {
  const { bootstrap, rpc, refresh, toast } = useApp();
  const settings = bootstrap?.settings;
  const header = sectionHeaders[section];
  const [defaultAgentId, setDefaultAgentId] = useState(settings?.defaultAgentId ?? "");
  const [defaultGroupId, setDefaultGroupId] = useState(settings?.defaultGroupId ?? "");
  const [routerAgentId, setRouterAgentId] = useState(settings?.routerAgentId ?? "");
  const [defaultWorkspaceId, setDefaultWorkspaceId] = useState(settings?.defaultWorkspaceId ?? "");
  const [saving, setSaving] = useState(false);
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
    try {
      const runtimes = await rpc<Bootstrap["runtimes"]>("app.detectRuntimes", {});
      toast(t("检测完成：{0} 个可用", runtimes.filter((runtime) => runtime.available).length), "success");
      await refresh();
    } catch {
      // handled by rpc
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
    <div className="page">
      {section !== "general" ? (
        <header className="page-header">
          <div>
            <h1>{t(header.title)}</h1>
            <p>{t(sectionHeaders[section].description)}</p>
          </div>
        </header>
      ) : null}
      <div className={section === "general" ? "page-body general-settings-scroll" : "page-body"}>
        {section === "general" ? (
          <div className="general-settings-content">
            <h1>{t(header.title)}</h1>
            <InterfaceLanguageSetting />
            <section aria-labelledby="general-defaults-title">
              <h2 className="general-settings-heading" id="general-defaults-title">{t("默认值")}</h2>
              <div className="general-settings-panel">
                <div className="setting-choice-row">
                  <div className="field-label" id="settings-default-agent-label">{t("默认 Agent")}</div>
                  <ChoiceSelect
                    aria-labelledby="settings-default-agent-label"
                    value={defaultAgentId}
                    options={(bootstrap?.agents ?? []).map((agent) => ({
                      value: agent.id,
                      label: `${agent.name} · ${agent.title}`,
                    }))}
                    onChange={setDefaultAgentId}
                  />
                </div>
                <div className="setting-choice-row">
                  <div className="field-label" id="settings-default-group-label">{t("默认小组")}</div>
                  <ChoiceSelect
                    aria-labelledby="settings-default-group-label"
                    value={defaultGroupId}
                    options={(bootstrap?.groups ?? []).map((group) => ({
                      value: group.id,
                      label: `${group.emoji} ${group.name}`,
                    }))}
                    onChange={setDefaultGroupId}
                  />
                </div>
                <div className="setting-choice-row">
                  <div className="field-label" id="settings-default-workspace-label">{t("默认工作区")}</div>
                  <ChoiceSelect
                    aria-labelledby="settings-default-workspace-label"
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
                <div className="general-settings-actions general-defaults-actions">
                  <button className="primary-button" disabled={saving} onClick={() => void saveSettings()}>
                    {saving ? t("保存中…") : t("保存默认值")}
                  </button>
                </div>
              </div>
            </section>

            <div className="general-settings-panel">
              <RuntimeSettings runtimes={bootstrap?.runtimes ?? []} onDetect={() => void detectRuntimes()} />
              <details className="general-settings-disclosure">
                <summary>
                  <span>{t("本地数据")}</span>
                  <span className="general-settings-summary">{bootstrap?.appVersion}</span>
                </summary>
                <div className="general-settings-disclosure-body">
                  <dl className="general-settings-data">
                    <dt>{t("数据目录")}</dt>
                    <dd className="general-data-path">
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
                  <div className="general-settings-actions">
                    <button className="ghost-button" onClick={() => void seedDemo()}>{t("载入演示数据")}</button>
                    <button className="ghost-button danger" onClick={() => setConfirmReset(true)}>
                      {t("重置本地数据…")}
                    </button>
                  </div>
                </div>
              </details>
            </div>
          </div>
        ) : null}

        {section === "workspaces" ? (
          <div className="card">
            <h3>{t("工作区")}</h3>
            <div style={{ overflowX: "auto" }}>
              <table className="table">
                <thead>
                  <tr>
                    <th>{t("名称")}</th>
                    <th>{t("路径")}</th>
                    <th>{t("分支")}</th>
                    <th>{t("Git 远端")}</th>
                    <th>{t("默认小组")}</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {(bootstrap?.workspaces ?? []).map((workspace) => {
                    const groups = (bootstrap?.groups ?? []).filter(
                      (group) => group.allowedWorkspaceIds.length === 0 || group.allowedWorkspaceIds.includes(workspace.id),
                    );
                    const currentGroupId = workspace.defaultGroupId ?? "";
                    const currentGroupUnavailable = currentGroupId !== "" && !groups.some((group) => group.id === currentGroupId);
                    return (
                      <tr key={workspace.id}>
                        <td>
                          {workspace.name}
                          <div className="step-sub">{workspace.kind === "repo" ? t("Git 仓库") : t("普通目录")}</div>
                        </td>
                        <td style={{ color: "var(--muted)", overflowWrap: "anywhere" }}>{workspace.path}</td>
                        <td>{workspace.defaultBranch ?? "—"}</td>
                        <td style={{ color: "var(--muted)", overflowWrap: "anywhere" }}>{workspace.gitRemote ?? "—"}</td>
                        <td style={{ minWidth: 120 }}>
                          <ChoiceSelect
                            aria-label={t("{0}的默认小组", workspace.name)}
                            value={currentGroupId}
                            disabled={workspaceSaving}
                            options={[
                              { value: "", label: t("未设置") },
                              ...(currentGroupUnavailable
                                ? [{ value: currentGroupId, label: t("当前小组不可用"), disabled: true }]
                                : []),
                              ...groups.map((group) => ({
                                value: group.id,
                                label: `${group.emoji} ${group.name}`,
                              })),
                            ]}
                            onChange={(groupId) => void setWorkspaceDefaultGroup(workspace.id, groupId)}
                          />
                        </td>
                        <td>
                          <button
                            className="ghost-button"
                            disabled={workspaceSaving}
                            onClick={() => void removeWorkspace(workspace)}
                          >
                            {t("移除")}
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                  {(bootstrap?.workspaces ?? []).length === 0 ? (
                    <tr>
                      <td colSpan={6} style={{ color: "var(--muted)" }}>
                        {t("还没有工作区。添加 Git 仓库或普通目录后，即可把 Todo 关联到该工作区。")}
                      </td>
                    </tr>
                  ) : null}
                </tbody>
              </table>
            </div>
            <div style={{ marginTop: 10 }}>
              <button className="ghost-button" disabled={workspaceSaving} onClick={() => void addWorkspace()}>
                {t("＋ 添加工作区")}
              </button>
            </div>
          </div>
        ) : null}

        {section === "routing" ? (
          <>
            <div className="card">
              <div className="setting-choice-list">
                <div className="setting-choice-row">
                  <h3 id="settings-router-agent-label">{t("路由 Agent")}</h3>
                  <ChoiceSelect
                    aria-labelledby="settings-router-agent-label"
                    value={routerAgentId}
                    options={(bootstrap?.agents ?? []).map((agent) => ({ value: agent.id, label: agent.name }))}
                    onChange={setRouterAgentId}
                  />
                </div>
                <button className="primary-button" disabled={saving} onClick={() => void saveSettings()}>
                  {saving ? t("保存中…") : t("保存路由 Agent")}
                </button>
              </div>
            </div>

            <div className="card">
              <h3>{t("路由规则")}</h3>
              <table className="table">
                <thead>
                  <tr>
                    <th>{t("规则")}</th>
                    <th>{t("匹配")}</th>
                    <th>{t("目标小组")}</th>
                    <th>{t("优先级")}</th>
                    <th>{t("启用")}</th>
                  </tr>
                </thead>
                <tbody>
                  {(bootstrap?.router?.rules ?? []).map((rule) => (
                    <tr key={rule.id}>
                      <td>{rule.name}</td>
                      <td>
                        {rule.matchKind} · {rule.matchValue}
                      </td>
                      <td>{bootstrap?.groups.find((group) => group.id === rule.groupId)?.name ?? rule.groupId}</td>
                      <td>{rule.priority}</td>
                      <td>{rule.enabled ? t("是") : t("否")}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <div style={{ marginTop: 8, color: "var(--muted)", fontSize: "0.88rem" }}>
                {t("规则先跑，AI 只做兜底建议，最终由你确认。M1 只读展示。")}
              </div>
            </div>
          </>
        ) : null}

        {section === "sources" ? (
          <div className="card">
            <h3>{t("来源")}</h3>
            <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              {(bootstrap?.sources ?? []).map((source) => (
                <div className="runtime-card" key={source.id}>
                  <div className="head">
                    {source.kind === "lark" ? t("飞书") : source.kind === "github" ? "GitHub" : source.kind}
                    <span className={`status ${source.running ? "status-ok" : source.enabled ? "status-warn" : "status-off"}`}>
                      {source.running ? t("● 运行中") : source.enabled ? t("● 已配置") : t("● 未启用")}
                    </span>
                  </div>
                  <div className="detail">
                    {source.name}
                    <br />
                    {source.detail}
                    <br />
                    <span style={{ color: "var(--dim)" }}>
                      {source.eventCount} {" " + t("条事件")}
                      {source.lastEventAt
                        ? t(" · 最近 {0}", new Date(source.lastEventAt).toLocaleString(interfaceLanguage()))
                        : t(" · 还没有事件")}
                    </span>
                  </div>
                </div>
              ))}
              {(bootstrap?.sources ?? []).length === 0 ? (
                <div style={{ color: "var(--muted)" }}>{t("还没有来源。给 Agent 绑定飞书 Bot，或添加一个 GitHub 仓库。")}</div>
              ) : null}
            </div>
            <div className="step-sub" style={{ marginTop: 10, lineHeight: 1.65 }}>
              {t("飞书复用本机") + " "} <code>lark-cli</code> {" " + t("的登录态；GitHub 复用") + " "} <code>gh</code>{t("。两个工具缺失时来源会显示为未启用，不影响本地 Todo 和会话。")}
            </div>
          </div>
        ) : null}
      </div>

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
    </div>
  );
}
