import { useMemo, useState } from "react";
import type { Agent, Effort, RuntimeKind } from "../protocol";
import { useApp } from "../state";
import { effortLabel, runtimeLabel } from "../lib/format";
import { Avatar, EmptyState, Modal } from "./ui";

export function AgentsView() {
  const { bootstrap, rpc, refresh, toast } = useApp();
  const agents = bootstrap?.agents ?? [];
  const [selectedId, setSelectedId] = useState<string | null>(agents[0]?.id ?? null);
  const [creating, setCreating] = useState(false);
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
                <h3>Bot</h3>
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
                  </div>
                ) : (
                  <div style={{ color: "#8a8a90" }}>
                    没有绑定 Bot。M2 接飞书后，可以给 Agent 绑定一个 profile 和路由策略。
                  </div>
                )}
              </div>
            </>
          )}
        </div>
      </div>
      {creating ? (
        <CreateAgentModal
          onClose={() => setCreating(false)}
          onCreated={async (agent) => {
            setCreating(false);
            setSelectedId(agent.id);
            await refresh();
            toast("Agent 已创建", "success");
          }}
        />
      ) : null}
    </div>
  );
}

function CreateAgentModal({
  onClose,
  onCreated,
}: {
  onClose: () => void;
  onCreated: (agent: Agent) => Promise<void>;
}) {
  const { bootstrap, rpc } = useApp();
  const runtimes = (bootstrap?.runtimes ?? []).filter(
    (runtime) => runtime.available && runtime.adapterReady,
  );
  const [name, setName] = useState("");
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [runtime, setRuntime] = useState<RuntimeKind>(runtimes[0]?.kind ?? "fake");
  const [model, setModel] = useState(
    runtimes[0]?.models.find((entry) => entry.isDefault)?.id ?? runtimes[0]?.models[0]?.id ?? "",
  );
  const [effort, setEffort] = useState<Effort>("medium");
  const [skills, setSkills] = useState("");
  const [systemPrompt, setSystemPrompt] = useState("");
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
      const agent = await rpc<Agent>("agent.create", {
        name: name.trim(),
        title: title.trim() || null,
        description: description.trim() || null,
        runtime,
        model,
        effort,
        systemPrompt: systemPrompt.trim() || null,
        skills: skills
          .split(/[,，\s]+/)
          .map((entry) => entry.trim())
          .filter(Boolean),
      });
      await onCreated(agent);
    } catch {
      // handled by rpc
    } finally {
      setSaving(false);
    }
  }

  return (
    <Modal
      title="新建 Agent"
      onClose={onClose}
      footer={
        <>
          <button className="ghost-button" onClick={onClose}>
            取消
          </button>
          <button className="primary-button" disabled={saving || !name.trim() || !model} onClick={() => void save()}>
            {saving ? "创建中…" : "创建"}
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
