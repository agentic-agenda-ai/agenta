import { useMemo, useState } from "react";
import type { Agent, BotBinding, BotRoute, Effort, RuntimeKind } from "../protocol";
import { useApp } from "../state";
import { effortLabel, runtimeLabel } from "../lib/format";
import { Avatar, EmptyState, Modal } from "./ui";

export function AgentsView() {
  const { bootstrap, rpc, refresh, toast } = useApp();
  const agents = bootstrap?.agents ?? [];
  const [selectedId, setSelectedId] = useState<string | null>(agents[0]?.id ?? null);
  const [creating, setCreating] = useState(false);
  const [editingAgent, setEditingAgent] = useState(false);
  const [editingBot, setEditingBot] = useState(false);
  const selected = agents.find((agent) => agent.id === selectedId) ?? agents[0];

  const memberships = (bootstrap?.memberships ?? []).filter(
    (membership) => membership.agentId === selected?.id,
  );

  return (
    <div className="page">
      <div className="page-header">
        <div>
          <h1>Agent</h1>
          <p>Agent = 运行时 + 模型 + 人设 + 技能 + 权限。小组和 Bot 都只是引用它。</p>
        </div>
        <div className="spacer" />
        <button className="primary-button" onClick={() => setCreating(true)}>
          ＋ 新建 Agent
        </button>
      </div>
      <div className="agent-layout">
        <div className="agent-side">
          <div className="section">全部 Agent · {agents.length}</div>
          {agents.map((agent) => (
            <button
              key={agent.id}
              className={`agent-row${selected?.id === agent.id ? " active" : ""}`}
              onClick={() => setSelectedId(agent.id)}
            >
              <Avatar name={agent.name} color={agent.color} />
              <div style={{ minWidth: 0 }}>
                <div className="name">{agent.name}</div>
                <div className="sub">
                  {runtimeLabel[agent.runtime]} · {agent.model}
                </div>
              </div>
            </button>
          ))}
        </div>
        <div className="agent-detail">
          {!selected ? (
            <EmptyState icon="🤖" title="还没有 Agent">
              完成 onboarding 后会自动创建一个默认 Agent。
            </EmptyState>
          ) : (
            <>
              <div className="detail-title-row">
                <Avatar name={selected.name} color={selected.color} large />
                <div style={{ flex: 1 }}>
                  <h2>{selected.name}</h2>
                  <div className="sub">{selected.title}</div>
                </div>
                <span className="chip blue">{runtimeLabel[selected.runtime]}</span>
                <span className="chip dim">{selected.model}</span>
                <span className="chip dim">{effortLabel[selected.effort]}</span>
                <button className="ghost-button" onClick={() => setEditingAgent(true)}>
                  编辑
                </button>
                <button
                  className="ghost-button danger"
                  onClick={() => {
                    if (
                      !window.confirm(
                        `删除 Agent「${selected.name}」？已归档会话和对应 worktree 也会被清理。`,
                      )
                    ) {
                      return;
                    }
                    void rpc("agent.delete", { agentId: selected.id })
                      .then(async () => {
                        setSelectedId(null);
                        await refresh();
                        toast("Agent 已删除", "success");
                      })
                      .catch(() => undefined);
                  }}
                >
                  删除
                </button>
              </div>
              <div className="card">
                <h3>人设</h3>
                <div style={{ lineHeight: 1.65, whiteSpace: "pre-wrap" }}>
                  {selected.description || "还没有描述。"}
                </div>
                {selected.systemPrompt ? (
                  <div style={{ marginTop: 10, color: "#b9b9be", whiteSpace: "pre-wrap", lineHeight: 1.6 }}>
                    {selected.systemPrompt}
                  </div>
                ) : null}
              </div>
              <div className="card">
                <h3>技能</h3>
                <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                  {selected.skills.length === 0 ? (
                    <span style={{ color: "#8a8a90" }}>没有单独配置技能，继承小组和成员关系。</span>
                  ) : (
                    selected.skills.map((skill) => (
                      <span className="chip purple" key={skill}>
                        {skill}
                      </span>
                    ))
                  )}
                </div>
              </div>
              <div className="card">
                <h3>权限（小组只能收紧，不能放宽）</h3>
                <div className="kv">
                  <span className="k">写文件</span>
                  <span>{selected.permissions.canWrite ? "允许" : "只读"}</span>
                  <span className="k">网络</span>
                  <span>{selected.permissions.canNetwork ? "允许" : "禁止"}</span>
                  <span className="k">执行命令</span>
                  <span>{selected.permissions.canRunCommands ? "允许" : "禁止"}</span>
                  <span className="k">机器</span>
                  <span>{selected.permissions.allowedMachines.join("、") || "本机"}</span>
                </div>
              </div>
              <div className="card">
                <h3>所在小组</h3>
                {memberships.length === 0 ? (
                  <div style={{ color: "#8a8a90" }}>还没有加入小组。</div>
                ) : (
                  <table className="table">
                    <thead>
                      <tr>
                        <th>小组</th>
                        <th>角色</th>
                        <th>职责</th>
                        <th>额外技能</th>
                      </tr>
                    </thead>
                    <tbody>
                      {memberships.map((membership) => {
                        const group = bootstrap?.groups.find((entry) => entry.id === membership.groupId);
                        return (
                          <tr key={membership.id}>
                            <td>
                              {group?.emoji} {group?.name ?? membership.groupId}
                            </td>
                            <td>{membership.role === "lead" ? "组长" : "成员"}</td>
                            <td>{membership.duty || "—"}</td>
                            <td>{membership.extraSkills.join("、") || "—"}</td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                )}
              </div>
              <div className="card">
                <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                  <h3 style={{ margin: 0 }}>Bot</h3>
                  <div className="spacer" />
                  <button className="ghost-button" onClick={() => setEditingBot(true)}>
                    {selected.bot ? "编辑绑定" : "绑定飞书 Bot"}
                  </button>
                </div>
                {selected.bot ? (
                  <div className="kv">
                    <span className="k">飞书 profile</span>
                    <span>{selected.bot.larkProfile}</span>
                    <span className="k">路由</span>
                    <span>
                      {selected.bot.routeTo === "self_"
                        ? "自己处理"
                        : selected.bot.routeTo === "group"
                          ? `交给小组 ${selected.bot.groupId ?? ""}`
                          : "交给 Router"}
                    </span>
                    <span className="k">仅响应</span>
                    <span>{selected.bot.ownerOpenId || "未配置（消息会被忽略）"}</span>
                  </div>
                ) : (
                  <div style={{ color: "#8a8a90", lineHeight: 1.65 }}>
                    没有绑定 Bot。绑定后，这个 Agent 会用对应的 lark-cli profile 长连接接收飞书消息，并按路由策略处理。
                  </div>
                )}
              </div>
            </>
          )}
        </div>
      </div>
      {editingBot && selected ? (
        <EditBotModal
          agent={selected}
          onClose={() => setEditingBot(false)}
          onSaved={async () => {
            setEditingBot(false);
            await refresh();
            toast("Bot 绑定已更新", "success");
          }}
        />
      ) : null}
      {creating || editingAgent ? (
        <CreateAgentModal
          agent={editingAgent ? selected : undefined}
          onClose={() => {
            setCreating(false);
            setEditingAgent(false);
          }}
          onCreated={async (agent) => {
            setCreating(false);
            setEditingAgent(false);
            setSelectedId(agent.id);
            await refresh();
            toast(editingAgent ? "Agent 已更新" : "Agent 已创建", "success");
          }}
        />
      ) : null}
    </div>
  );
}

function EditBotModal({
  agent,
  onClose,
  onSaved,
}: {
  agent: Agent;
  onClose: () => void;
  onSaved: () => Promise<void>;
}) {
  const { bootstrap, rpc } = useApp();
  const [profile, setProfile] = useState(agent.bot?.larkProfile ?? "");
  const [route, setRoute] = useState<BotRoute>(agent.bot?.routeTo ?? "router");
  const [groupId, setGroupId] = useState(agent.bot?.groupId ?? "");
  const [ownerOpenId, setOwnerOpenId] = useState(agent.bot?.ownerOpenId ?? "");
  const [saving, setSaving] = useState(false);

  async function save() {
    if (!profile.trim()) return;
    setSaving(true);
    try {
      const bot: BotBinding = {
        larkProfile: profile.trim(),
        routeTo: route,
        groupId: route === "group" ? groupId || null : null,
        ownerOpenId: ownerOpenId.trim() || null,
      };
      await rpc("agent.updateBot", { agentId: agent.id, bot });
      await onSaved();
    } catch {
      // handled by rpc
    } finally {
      setSaving(false);
    }
  }

  async function unbind() {
    setSaving(true);
    try {
      await rpc("agent.updateBot", { agentId: agent.id, bot: null });
      await onSaved();
    } catch {
      // handled by rpc
    } finally {
      setSaving(false);
    }
  }

  return (
    <Modal
      title={`绑定飞书 Bot · ${agent.name}`}
      onClose={onClose}
      footer={
        <>
          {agent.bot ? (
            <button className="ghost-button danger" disabled={saving} onClick={() => void unbind()}>
              解除绑定
            </button>
          ) : null}
          <div className="spacer" />
          <button className="ghost-button" onClick={onClose}>
            取消
          </button>
          <button className="primary-button" disabled={saving || !profile.trim()} onClick={() => void save()}>
            {saving ? "保存中…" : "保存"}
          </button>
        </>
      }
    >
      <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
        <div>
          <div className="field-label">lark-cli profile</div>
          <input
            className="text-input"
            value={profile}
            onChange={(event) => setProfile(event.target.value)}
            placeholder="cli_xxxxxxxxxxxxxxxx"
          />
          <div className="step-sub" style={{ marginTop: 6 }}>
            用 `lark-cli auth list` 查看已有 profile。每个 Bot 会单独起一个长连接。
          </div>
        </div>
        <div>
          <div className="field-label">owner open_id</div>
          <input
            className="text-input"
            value={ownerOpenId}
            onChange={(event) => setOwnerOpenId(event.target.value)}
            placeholder="ou_xxxxxxxxxxxxxxxx（留空自动用 whoami 获取）"
          />
          <div className="step-sub" style={{ marginTop: 6 }}>
            只有这个飞书用户的消息会创建 Todo 或进入收件箱；留空时保存会自动调用 `lark-cli whoami`。
          </div>
        </div>
        <div>
          <div className="field-label">消息路由</div>
          <select className="select" value={route} onChange={(event) => setRoute(event.target.value as BotRoute)}>
            <option value="router">交给 Router（先进收件箱）</option>
            <option value="self_">自己直接处理（建 Todo 并分配给自己）</option>
            <option value="group">交给指定小组</option>
          </select>
        </div>
        {route === "group" ? (
          <div>
            <div className="field-label">目标小组</div>
            <select className="select" value={groupId} onChange={(event) => setGroupId(event.target.value)}>
              <option value="">默认小组</option>
              {(bootstrap?.groups ?? []).map((group) => (
                <option key={group.id} value={group.id}>
                  {group.emoji} {group.name}
                </option>
              ))}
            </select>
          </div>
        ) : null}
        <div className="step-sub">
          飞书消息默认进收件箱；选“自己”或“小组”后会直接创建 Todo。GitHub 上带 `agenta` label 的 issue 会直接交给 Router Agent。
        </div>
      </div>
    </Modal>
  );
}

function CreateAgentModal({
  agent,
  onClose,
  onCreated,
}: {
  agent?: Agent;
  onClose: () => void;
  onCreated: (agent: Agent) => Promise<void>;
}) {
  const { bootstrap, rpc } = useApp();
  const runtimes = (bootstrap?.runtimes ?? []).filter(
    (runtime) => runtime.available && runtime.adapterReady,
  );
  const [name, setName] = useState(agent?.name ?? "");
  const [title, setTitle] = useState(agent?.title ?? "");
  const [description, setDescription] = useState(agent?.description ?? "");
  const [runtime, setRuntime] = useState<RuntimeKind>(
    agent?.runtime ?? runtimes[0]?.kind ?? "fake",
  );
  const [model, setModel] = useState(
    agent?.model ??
      runtimes[0]?.models.find((entry) => entry.isDefault)?.id ??
      runtimes[0]?.models[0]?.id ??
      "",
  );
  const [effort, setEffort] = useState<Effort>(agent?.effort ?? "medium");
  const [skills, setSkills] = useState(agent?.skills.join(", ") ?? "");
  const [systemPrompt, setSystemPrompt] = useState(agent?.systemPrompt ?? "");
  const [saving, setSaving] = useState(false);

  const selectedRuntime = useMemo(
    () => runtimes.find((entry) => entry.kind === runtime),
    [runtime, runtimes],
  );

  function changeRuntime(kind: RuntimeKind) {
    setRuntime(kind);
    const info = runtimes.find((entry) => entry.kind === kind);
    const preferred = info?.models.find((entry) => entry.isDefault) ?? info?.models[0];
    setModel(preferred?.id ?? "");
  }

  async function save() {
    if (!name.trim() || !model) return;
    setSaving(true);
    try {
      const payload = {
        name: name.trim(),
        title: title.trim() || "Agent",
        description: description.trim(),
        runtime,
        model,
        effort,
        systemPrompt: systemPrompt.trim(),
        skills: skills
          .split(/[,，\s]+/)
          .map((entry) => entry.trim())
          .filter(Boolean),
      };
      const saved = agent
        ? await rpc<Agent>("agent.update", { agentId: agent.id, ...payload })
        : await rpc<Agent>("agent.create", payload);
      await onCreated(saved);
    } catch {
      // handled by rpc
    } finally {
      setSaving(false);
    }
  }

  return (
    <Modal
      title={agent ? "编辑 Agent" : "新建 Agent"}
      onClose={onClose}
      footer={
        <>
          <button className="ghost-button" onClick={onClose}>
            取消
          </button>
          <button className="primary-button" disabled={saving || !name.trim() || !model} onClick={() => void save()}>
            {saving ? "保存中…" : agent ? "保存" : "创建"}
          </button>
        </>
      }
    >
      <div className="row-2">
        <div>
          <div className="field-label">名称</div>
          <input className="text-input" value={name} onChange={(event) => setName(event.target.value)} placeholder="例如：小研" />
        </div>
        <div>
          <div className="field-label">一句话定位</div>
          <input className="text-input" value={title} onChange={(event) => setTitle(event.target.value)} placeholder="推理优化工程师" />
        </div>
      </div>
      <div>
        <div className="field-label">描述</div>
        <textarea className="textarea" value={description} onChange={(event) => setDescription(event.target.value)} placeholder="它擅长什么、什么时候找它。" />
      </div>
      <div className="row-2">
        <div>
          <div className="field-label">运行时</div>
          <select className="select" value={runtime} onChange={(event) => changeRuntime(event.target.value as RuntimeKind)}>
            {runtimes.map((entry) => (
              <option key={entry.kind} value={entry.kind}>
                {runtimeLabel[entry.kind]}
              </option>
            ))}
          </select>
        </div>
        <div>
          <div className="field-label">模型</div>
          {selectedRuntime && selectedRuntime.models.length > 0 ? (
            <select className="select" value={model} onChange={(event) => setModel(event.target.value)}>
              {selectedRuntime.models.map((entry) => (
                <option key={entry.id} value={entry.id}>
                  {entry.name}
                </option>
              ))}
            </select>
          ) : (
            <input className="text-input" value={model} onChange={(event) => setModel(event.target.value)} />
          )}
        </div>
      </div>
      <div className="row-2">
        <div>
          <div className="field-label">思考强度</div>
          <div className="effort">
            {(["low", "medium", "high"] as Effort[]).map((option) => (
              <button key={option} className={effort === option ? "active" : ""} onClick={() => setEffort(option)}>
                {effortLabel[option]}
              </button>
            ))}
          </div>
        </div>
        <div>
          <div className="field-label">技能（逗号分隔）</div>
          <input className="text-input" value={skills} onChange={(event) => setSkills(event.target.value)} placeholder="inference-opt, lark-doc" />
        </div>
      </div>
      <div>
        <div className="field-label">系统提示词（可选）</div>
        <textarea className="textarea" value={systemPrompt} onChange={(event) => setSystemPrompt(event.target.value)} placeholder="你是一个…" />
      </div>
    </Modal>
  );
}
