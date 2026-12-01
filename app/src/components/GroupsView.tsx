import { useState } from "react";
import type { Group } from "../protocol";
import { useApp } from "../state";
import { Avatar, EmptyState, Modal } from "./ui";

export function GroupsView() {
  const { bootstrap, rpc, refresh, toast } = useApp();
  const groups = bootstrap?.groups ?? [];
  const [selectedId, setSelectedId] = useState<string | null>(groups[0]?.id ?? null);
  const [creating, setCreating] = useState(false);
  const [editing, setEditing] = useState(false);
  const selected = groups.find((group) => group.id === selectedId) ?? groups[0];
  const memberships = (bootstrap?.memberships ?? []).filter(
    (membership) => membership.groupId === selected?.id,
  );
  const leadMembership = memberships.find((membership) => membership.role === "lead");
  const lead = bootstrap?.agents.find((agent) => agent.id === selected?.leadAgentId);

  return (
    <div className="page">
      <div className="page-header">
        <div>
          <h1>小组与路由</h1>
          <p>小组 = 组长 + 成员 + 授予的技能 + 允许的仓库。技能取并集，权限取交集。</p>
        </div>
        <div className="spacer" />
        <button className="primary-button" onClick={() => setCreating(true)}>
          ＋ 新建小组
        </button>
      </div>
      <div className="group-layout">
        <div className="group-side">
          <div className="section">小组 · {groups.length}</div>
          {groups.map((group) => (
            <button
              key={group.id}
              className={`group-row${selected?.id === group.id ? " active" : ""}`}
              onClick={() => setSelectedId(group.id)}
            >
              <span style={{ fontSize: 18 }}>{group.emoji}</span>
              <div style={{ minWidth: 0 }}>
                <div className="name">{group.name}</div>
                <div className="sub">
                  {(bootstrap?.memberships ?? []).filter((entry) => entry.groupId === group.id).length} 人
                </div>
              </div>
            </button>
          ))}
        </div>
        <div className="group-detail">
          {!selected ? (
            <EmptyState icon="👥" title="还没有小组">
              完成 onboarding 后会自动创建一个默认组。
            </EmptyState>
          ) : (
            <>
              <div className="detail-title-row">
                <span style={{ fontSize: 30 }}>{selected.emoji}</span>
                <div style={{ flex: 1 }}>
                  <h2>{selected.name}</h2>
                  <div className="sub">{selected.description || "没有描述"}</div>
                </div>
                <span className="chip dim">{memberships.length} 位成员</span>
                <button className="ghost-button" onClick={() => setEditing(true)}>
                  编辑
                </button>
                <button
                  className="ghost-button danger"
                  onClick={() => {
                    if (!window.confirm(`删除小组「${selected.name}」？已归档会话会保留，但不再属于这个小组。`)) return;
                    void rpc("group.delete", { groupId: selected.id })
                      .then(async () => {
                        setSelectedId(null);
                        await refresh();
                        toast("小组已删除", "success");
                      })
                      .catch(() => undefined);
                  }}
                >
                  删除
                </button>
              </div>

              <div className="card">
                <h3>组长</h3>
                {lead ? (
                  <div style={{ display: "flex", alignItems: "center", gap: 9 }}>
                    <Avatar name={lead.name} color={lead.color} large />
                    <div>
                      <div style={{ fontWeight: 600 }}>{lead.name}</div>
                      <div style={{ color: "#8a8a90", fontSize: 11.5 }}>
                        {lead.title} · {leadMembership?.duty || "负责分派、汇总、对用户回话"}
                      </div>
                    </div>
                  </div>
                ) : (
                  <div style={{ color: "#8a8a90" }}>没有组长。</div>
                )}
              </div>

              <div>
                <div className="field-label">成员</div>
                <div className="member-grid">
                  {memberships.map((membership) => {
                    const agent = bootstrap?.agents.find((entry) => entry.id === membership.agentId);
                    return (
                      <div className="member-card" key={membership.id}>
                        <div className="head">
                          <Avatar name={agent?.name ?? "?"} color={agent?.color} />
                          {agent?.name ?? membership.agentId}
                          <span className={`role${membership.role === "member" ? " member" : ""}`}>
                            {membership.role === "lead" ? "组长" : "成员"}
                          </span>
                        </div>
                        <div className="body">
                          {membership.duty || agent?.title || "—"}
                          {membership.extraSkills.length > 0 ? (
                            <div style={{ marginTop: 5 }}>
                              {membership.extraSkills.map((skill) => (
                                <span className="chip purple" key={skill} style={{ marginRight: 4 }}>
                                  {skill}
                                </span>
                              ))}
                            </div>
                          ) : null}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>

              <div className="card">
                <h3>授予的技能（并集）</h3>
                <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                  {selected.grantedSkills.length === 0 ? (
                    <span style={{ color: "#8a8a90" }}>没有单独授予，成员用自己的技能。</span>
                  ) : (
                    selected.grantedSkills.map((skill) => (
                      <span className="chip purple" key={skill}>
                        {skill}
                      </span>
                    ))
                  )}
                </div>
              </div>

              <div className="card">
                <h3>允许的仓库</h3>
                <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                  {selected.allowedWorkspaceIds.length === 0 ? (
                    <span style={{ color: "#8a8a90" }}>不限制，按 Todo 的 workspace 来。</span>
                  ) : (
                    selected.allowedWorkspaceIds.map((id) => {
                      const workspace = bootstrap?.workspaces.find((entry) => entry.id === id);
                      return (
                        <span className="chip" key={id}>
                          ⌥ {workspace?.name ?? id}
                        </span>
                      );
                    })
                  )}
                </div>
              </div>

              <div className="card">
                <h3>组规</h3>
                {selected.rules.length === 0 ? (
                  <div style={{ color: "#8a8a90" }}>没有组规。M1 先靠组长的人设。</div>
                ) : (
                  <ul style={{ margin: 0, paddingLeft: 18, lineHeight: 1.7 }}>
                    {selected.rules.map((rule) => (
                      <li key={rule}>{rule}</li>
                    ))}
                  </ul>
                )}
              </div>

              <div className="card">
                <h3>路由规则</h3>
                <div style={{ color: "#8a8a90", marginBottom: 8 }}>
                  路由 Agent：{bootstrap?.agents.find((agent) => agent.id === bootstrap.router?.agentId)?.name ?? "未设置"}
                </div>
                <table className="table">
                  <thead>
                    <tr>
                      <th>规则</th>
                      <th>匹配</th>
                      <th>目标</th>
                      <th>优先级</th>
                    </tr>
                  </thead>
                  <tbody>
                    {(bootstrap?.router?.rules ?? []).map((rule) => (
                      <tr key={rule.id}>
                        <td>{rule.name}</td>
                        <td>
                          {rule.matchKind} · {rule.matchValue}
                        </td>
                        <td>
                          {bootstrap?.groups.find((group) => group.id === rule.groupId)?.name ?? rule.groupId}
                        </td>
                        <td>{rule.priority}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </>
          )}
        </div>
      </div>
      {creating || editing ? (
        <CreateGroupModal
          group={editing ? selected : undefined}
          onClose={() => {
            setCreating(false);
            setEditing(false);
          }}
          onCreated={async (group) => {
            setCreating(false);
            setEditing(false);
            setSelectedId(group.id);
            await refresh();
            toast(editing ? "小组已更新" : "小组已创建", "success");
          }}
        />
      ) : null}
    </div>
  );
}

function CreateGroupModal({
  group,
  onClose,
  onCreated,
}: {
  group?: Group;
  onClose: () => void;
  onCreated: (group: Group) => Promise<void>;
}) {
  const { bootstrap, rpc } = useApp();
  const agents = bootstrap?.agents ?? [];
  const workspaces = bootstrap?.workspaces ?? [];
  const [name, setName] = useState(group?.name ?? "");
  const [emoji, setEmoji] = useState(group?.emoji ?? "🧠");
  const [description, setDescription] = useState(group?.description ?? "");
  const [leadId, setLeadId] = useState(group?.leadAgentId ?? agents[0]?.id ?? "");
  const [memberIds, setMemberIds] = useState<string[]>(
    (bootstrap?.memberships ?? [])
      .filter((membership) => membership.groupId === group?.id && membership.role === "member")
      .map((membership) => membership.agentId),
  );
  const [skills, setSkills] = useState(group?.grantedSkills.join(", ") ?? "");
  const [workspaceIds, setWorkspaceIds] = useState<string[]>(
    group?.allowedWorkspaceIds ?? [],
  );
  const [saving, setSaving] = useState(false);

  function toggleMember(id: string) {
    setMemberIds((current) =>
      current.includes(id) ? current.filter((entry) => entry !== id) : [...current, id],
    );
  }

  function toggleWorkspace(id: string) {
    setWorkspaceIds((current) =>
      current.includes(id) ? current.filter((entry) => entry !== id) : [...current, id],
    );
  }

  async function save() {
    if (!name.trim() || !leadId) return;
    setSaving(true);
    try {
      const payload = {
        name: name.trim(),
        emoji,
        description: description.trim(),
        leadAgentId: leadId,
        memberIds,
        grantedSkills: skills
          .split(/[,，\s]+/)
          .map((entry) => entry.trim())
          .filter(Boolean),
        allowedWorkspaceIds: workspaceIds,
      };
      const saved = group
        ? await rpc<Group>("group.update", { groupId: group.id, ...payload })
        : await rpc<Group>("group.create", payload);
      await onCreated(saved);
    } catch {
      // handled by rpc
    } finally {
      setSaving(false);
    }
  }

  return (
    <Modal
      title={group ? "编辑小组" : "新建小组"}
      onClose={onClose}
      footer={
        <>
          <button className="ghost-button" onClick={onClose}>
            取消
          </button>
          <button className="primary-button" disabled={saving || !name.trim() || !leadId} onClick={() => void save()}>
            {saving ? "保存中…" : group ? "保存" : "创建"}
          </button>
        </>
      }
    >
      <div className="row-2">
        <div style={{ flex: "0 0 90px" }}>
          <div className="field-label">Emoji</div>
          <input className="text-input" value={emoji} onChange={(event) => setEmoji(event.target.value)} />
        </div>
        <div>
          <div className="field-label">小组名</div>
          <input className="text-input" value={name} onChange={(event) => setName(event.target.value)} placeholder="推理优化" />
        </div>
      </div>
      <div>
        <div className="field-label">描述</div>
        <textarea className="textarea" value={description} onChange={(event) => setDescription(event.target.value)} />
      </div>
      <div>
        <div className="field-label">组长</div>
        <select className="select" value={leadId} onChange={(event) => setLeadId(event.target.value)}>
          {agents.map((agent) => (
            <option key={agent.id} value={agent.id}>
              {agent.name} · {agent.title}
            </option>
          ))}
        </select>
      </div>
      <div>
        <div className="field-label">成员（可多选）</div>
        <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
          {agents
            .filter((agent) => agent.id !== leadId)
            .map((agent) => (
              <button
                key={agent.id}
                className={`chip ${memberIds.includes(agent.id) ? "blue" : "dim"}`}
                onClick={() => toggleMember(agent.id)}
                type="button"
              >
                {agent.name}
              </button>
            ))}
        </div>
      </div>
      <div>
        <div className="field-label">授予的技能（逗号分隔）</div>
        <input className="text-input" value={skills} onChange={(event) => setSkills(event.target.value)} placeholder="lark-doc, inference-opt" />
      </div>
      {workspaces.length > 0 ? (
        <div>
          <div className="field-label">允许的仓库</div>
          <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
            {workspaces.map((workspace) => (
              <button
                key={workspace.id}
                className={`chip ${workspaceIds.includes(workspace.id) ? "blue" : "dim"}`}
                onClick={() => toggleWorkspace(workspace.id)}
                type="button"
              >
                {workspace.name}
              </button>
            ))}
          </div>
        </div>
      ) : null}
    </Modal>
  );
}
