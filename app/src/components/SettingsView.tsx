import { useEffect, useState } from "react";
import type { Bootstrap } from "../protocol";
import { useApp } from "../state";
import { runtimeLabel } from "../lib/format";
import { Modal } from "./ui";

export function SettingsView() {
  const { bootstrap, rpc, refresh, toast } = useApp();
  const settings = bootstrap?.settings;
  const [defaultAgentId, setDefaultAgentId] = useState(settings?.defaultAgentId ?? "");
  const [defaultGroupId, setDefaultGroupId] = useState(settings?.defaultGroupId ?? "");
  const [routerAgentId, setRouterAgentId] = useState(settings?.routerAgentId ?? "");
  const [defaultWorkspaceId, setDefaultWorkspaceId] = useState(settings?.defaultWorkspaceId ?? "");
  const [saving, setSaving] = useState(false);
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
      await rpc("settings.update", {
        defaultAgentId: defaultAgentId || null,
        defaultGroupId: defaultGroupId || null,
        routerAgentId: routerAgentId || null,
        defaultWorkspaceId: defaultWorkspaceId || null,
        theme: null,
        captureShortcut: null,
      });
      await refresh();
      toast("设置已保存", "success");
    } catch {
      // handled by rpc
    } finally {
      setSaving(false);
    }
  }

  async function detectRuntimes() {
    try {
      const runtimes = await rpc<Bootstrap["runtimes"]>("app.detectRuntimes", {});
      toast(`检测完成：${runtimes.filter((runtime) => runtime.available).length} 个可用`, "success");
      await refresh();
    } catch {
      // handled by rpc
    }
  }

  async function addWorkspace() {
    const directory = await window.agenta?.pickDirectory();
    if (!directory) return;
    try {
      await rpc("workspace.add", { path: directory, name: null });
      await refresh();
      toast("仓库已添加", "success");
    } catch {
      // handled by rpc
    }
  }

  async function removeWorkspace(id: string) {
    const workspace = bootstrap?.workspaces.find((entry) => entry.id === id);
    if (
      !window.confirm(
        `移除仓库「${workspace?.name ?? id}」？归档会话的 worktree 会一并清理，未归档会话需要先归档。`,
      )
    ) {
      return;
    }
    try {
      await rpc("workspace.remove", { id });
      await refresh();
      toast("仓库已移除", "success");
    } catch {
      // handled by rpc
    }
  }

  async function seedDemo() {
    try {
      await rpc("app.seedDemo", {});
      await refresh();
      toast("演示数据已载入", "success");
    } catch {
      // handled by rpc
    }
  }

  async function reset() {
    try {
      await rpc("app.reset", { confirm: true });
      setConfirmReset(false);
      await refresh();
      toast("本地数据已重置", "success");
    } catch {
      // handled by rpc
    }
  }

  return (
    <div className="page">
      <div className="page-header">
        <div>
          <h1>设置</h1>
          <p>运行时、默认 Agent / 小组 / 路由、仓库和本地数据。</p>
        </div>
        <div className="spacer" />
        <button className="ghost-button" onClick={() => void detectRuntimes()}>
          重新检测运行时
        </button>
      </div>
      <div className="page-body">
        <div className="settings-grid">
          <div className="card">
            <h3>运行时</h3>
            <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              {(bootstrap?.runtimes ?? []).map((runtime) => (
                <div className="runtime-card" key={runtime.kind}>
                  <div className="head">
                    {runtimeLabel[runtime.kind]}
                    <span className={`status ${runtime.available && runtime.adapterReady ? (runtime.loggedIn || runtime.kind === "fake" ? "status-ok" : "status-warn") : runtime.available ? "status-warn" : "status-off"}`}>
                      {!runtime.available
                        ? "● 未安装"
                        : !runtime.adapterReady
                          ? "● 待接入"
                          : runtime.kind === "fake"
                            ? "● 可用"
                            : runtime.loggedIn
                              ? "● 已登录"
                              : "● 未登录"}
                    </span>
                  </div>
                  <div className="detail">
                    {runtime.version ? `v${runtime.version.replace(/^codex-cli\s+/, "")} · ` : ""}
                    {runtime.models.length} 个模型
                    <br />
                    {runtime.detail}
                    {runtime.path ? (
                      <>
                        <br />
                        <span style={{ color: "#6f6f76" }}>{runtime.path}</span>
                      </>
                    ) : null}
                  </div>
                </div>
              ))}
            </div>
          </div>

          <div className="card">
            <h3>默认值</h3>
            <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
              <div>
                <div className="field-label">默认 Agent</div>
                <select className="select" value={defaultAgentId} onChange={(event) => setDefaultAgentId(event.target.value)}>
                  {(bootstrap?.agents ?? []).map((agent) => (
                    <option key={agent.id} value={agent.id}>
                      {agent.name} · {agent.title}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <div className="field-label">默认小组</div>
                <select className="select" value={defaultGroupId} onChange={(event) => setDefaultGroupId(event.target.value)}>
                  {(bootstrap?.groups ?? []).map((group) => (
                    <option key={group.id} value={group.id}>
                      {group.emoji} {group.name}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <div className="field-label">路由 Agent</div>
                <select className="select" value={routerAgentId} onChange={(event) => setRouterAgentId(event.target.value)}>
                  {(bootstrap?.agents ?? []).map((agent) => (
                    <option key={agent.id} value={agent.id}>
                      {agent.name}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <div className="field-label">默认工作目录</div>
                <select className="select" value={defaultWorkspaceId} onChange={(event) => setDefaultWorkspaceId(event.target.value)}>
                  <option value="">临时目录</option>
                  {(bootstrap?.workspaces ?? []).map((workspace) => (
                    <option key={workspace.id} value={workspace.id}>
                      {workspace.name}
                    </option>
                  ))}
                </select>
              </div>
              <button className="primary-button" disabled={saving} onClick={() => void saveSettings()}>
                {saving ? "保存中…" : "保存默认值"}
              </button>
            </div>
          </div>
        </div>

        <div className="card">
          <h3>来源</h3>
          <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            {(bootstrap?.sources ?? []).map((source) => (
              <div className="runtime-card" key={source.id}>
                <div className="head">
                  {source.kind === "lark" ? "飞书" : source.kind === "github" ? "GitHub" : source.kind}
                  <span className={`status ${source.running ? "status-ok" : source.enabled ? "status-warn" : "status-off"}`}>
                    {source.running ? "● 运行中" : source.enabled ? "● 已配置" : "● 未启用"}
                  </span>
                </div>
                <div className="detail">
                  {source.name}
                  <br />
                  {source.detail}
                  <br />
                  <span style={{ color: "#6f6f76" }}>
                    {source.eventCount} 条事件
                    {source.lastEventAt
                      ? ` · 最近 ${new Date(source.lastEventAt).toLocaleString()}`
                      : " · 还没有事件"}
                  </span>
                </div>
              </div>
            ))}
            {(bootstrap?.sources ?? []).length === 0 ? (
              <div style={{ color: "#8a8a90" }}>还没有来源。给 Agent 绑定飞书 Bot，或添加一个 GitHub 仓库。</div>
            ) : null}
          </div>
          <div className="step-sub" style={{ marginTop: 10, lineHeight: 1.65 }}>
            飞书复用本机 <code>lark-cli</code> 的登录态；GitHub 复用 <code>gh</code>。两个工具缺失时来源会显示为未启用，不影响本地 Todo 和会话。
          </div>
        </div>

        <div className="card">
          <h3>仓库</h3>
          <table className="table">
            <thead>
              <tr>
                <th>名称</th>
                <th>路径</th>
                <th>分支</th>
                <th>GitHub</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {(bootstrap?.workspaces ?? []).map((workspace) => (
                <tr key={workspace.id}>
                  <td>{workspace.name}</td>
                  <td style={{ color: "#9a9aa0" }}>{workspace.path}</td>
                  <td>{workspace.defaultBranch ?? "—"}</td>
                  <td style={{ color: "#9a9aa0" }}>{workspace.gitRemote ?? "—"}</td>
                  <td>
                    <button className="ghost-button" onClick={() => void removeWorkspace(workspace.id)}>
                      移除
                    </button>
                  </td>
                </tr>
              ))}
              {(bootstrap?.workspaces ?? []).length === 0 ? (
                <tr>
                  <td colSpan={5} style={{ color: "#8a8a90" }}>
                    还没有仓库。添加后，会话会为每个 Todo 建独立 worktree。
                  </td>
                </tr>
              ) : null}
            </tbody>
          </table>
          <div style={{ marginTop: 10 }}>
            <button className="ghost-button" onClick={() => void addWorkspace()}>
              ＋ 添加仓库目录
            </button>
          </div>
        </div>

        <div className="card">
          <h3>路由规则</h3>
          <table className="table">
            <thead>
              <tr>
                <th>规则</th>
                <th>匹配</th>
                <th>目标小组</th>
                <th>优先级</th>
                <th>启用</th>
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
                  <td>{rule.enabled ? "是" : "否"}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <div style={{ marginTop: 8, color: "#8a8a90", fontSize: 11 }}>
            规则先跑，AI 只做兜底建议，最终由你确认。M1 只读展示。
          </div>
        </div>

        <div className="card">
          <h3>本地数据</h3>
          <div className="kv">
            <span className="k">数据目录</span>
            <span style={{ display: "flex", gap: 8, alignItems: "center" }}>
              <code style={{ color: "#b9b9be" }}>{bootstrap?.home}</code>
              <button className="ghost-button" onClick={() => bootstrap && window.agenta?.openPath(bootstrap.home)}>
                打开
              </button>
            </span>
            <span className="k">版本</span>
            <span>{bootstrap?.appVersion}</span>
            <span className="k">连接</span>
            <span>agentad · 127.0.0.1</span>
          </div>
          <div style={{ display: "flex", gap: 8, marginTop: 12, flexWrap: "wrap" }}>
            <button className="ghost-button" onClick={() => void seedDemo()}>
              载入演示数据
            </button>
            <button className="ghost-button danger" onClick={() => setConfirmReset(true)}>
              重置本地数据…
            </button>
          </div>
        </div>
      </div>

      {confirmReset ? (
        <Modal
          title="重置本地数据"
          onClose={() => setConfirmReset(false)}
          footer={
            <>
              <button className="ghost-button" onClick={() => setConfirmReset(false)}>
                取消
              </button>
              <button className="primary-button" onClick={() => void reset()}>
                确认重置
              </button>
            </>
          }
        >
          <div style={{ lineHeight: 1.65 }}>
            会清空 Agent、小组、Todo、会话和收件箱，并重新进入 onboarding。worktree 目录不会自动删除。
          </div>
        </Modal>
      ) : null}
    </div>
  );
}
