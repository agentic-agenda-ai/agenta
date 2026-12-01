import { t } from "../lib/i18n";
import { useState } from "react";
import type { CreateGroupParams, Group, UpdateGroupParams } from "../protocol";
import { useApp } from "../state";
import { CheckboxChoices, ChoiceSelect } from "./ChoiceControls";
import { SkillPicker } from "./SkillPicker";
import { SettingsPage } from "./SettingsPage";
import { Avatar, EmptyState, Modal } from "./ui";

export function GroupsView() {
  const { bootstrap, rpc, refresh, toast } = useApp();
  const groups = bootstrap?.groups ?? [];
  const [selectedId, setSelectedId] = useState<string | null>(groups[0]?.id ?? null);
  const [creating, setCreating] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const selected = groups.find((group) => group.id === selectedId) ?? groups[0];
  const editingGroup = groups.find((group) => group.id === editingId);
  const memberships = (bootstrap?.memberships ?? []).filter(
    (membership) => membership.groupId === selected?.id,
  );
  const leadMembership = memberships.find((membership) => membership.role === "lead");
  const lead = bootstrap?.agents.find((agent) => agent.id === selected?.leadAgentId);

  return (
    <>
      <SettingsPage
        title={t("小组")}
        subtitle={t("小组 = 组长 + 成员 + 授予的技能 + 允许的工作区。技能取并集，权限取交集。")}
        action={
          <button className="primary-button" onClick={() => setCreating(true)}>
            {t("＋ 新建小组")}
          </button>
        }
      >
        {selected ? (
          <div className="settings-entity-layout">
            <div className="settings-panel settings-entity-list" role="group" aria-label={t("小组")}>
              {groups.map((group) => (
                <button
                  key={group.id}
                  className="settings-entity-row"
                  aria-pressed={selected?.id === group.id}
                  onClick={() => setSelectedId(group.id)}
                >
                  <span className="settings-entity-emoji" aria-hidden="true">{group.emoji}</span>
                  <span className="settings-entity-label">
                    <strong title={group.name}>{group.name}</strong>
                    <span className="settings-row-meta">
                      {(bootstrap?.memberships ?? []).filter((entry) => entry.groupId === group.id).length} {" " + t("人")}
                    </span>
                  </span>
                </button>
              ))}
            </div>
            <div className="settings-entity-detail">
              <div className="settings-entity-heading">
                <span className="settings-entity-emoji large" aria-hidden="true">{selected.emoji}</span>
                <div className="settings-entity-name">
                  <h2>{selected.name}</h2>
                  {selected.description ? <div className="settings-row-meta">{selected.description}</div> : null}
                </div>
                <div className="settings-actions">
                  <button className="ghost-button" onClick={() => setEditingId(selected.id)}>
                    {t("编辑")}
                  </button>
                  <button
                    className="ghost-button danger"
                    onClick={() => {
                      if (!window.confirm(t("删除小组「{0}」？已归档会话会保留，但不再属于这个小组。", selected.name))) return;
                      void rpc("group.delete", { groupId: selected.id })
                        .then(async () => {
                          setSelectedId(null);
                          await refresh();
                          toast(t("小组已删除"), "success");
                        })
                        .catch(() => undefined);
                    }}
                  >
                    {t("删除")}
                  </button>
                </div>
              </div>

              <div className="settings-panel settings-detail-block">
                <h3>{t("成员")}</h3>
                {lead ? (
                  <div className="settings-member">
                    <Avatar name={lead.name} color={lead.color} />
                    <div className="settings-member-copy">
                      <strong>{lead.name}</strong>
                      <div className="settings-row-meta">
                        {lead.title} · {leadMembership?.duty || t("负责分派、汇总、对用户回话")}
                      </div>
                      {leadMembership?.extraSkills.length ? (
                        <div className="skill-summary">
                          {leadMembership.extraSkills.map((skill) => <span className="chip purple" key={skill}>{skill}</span>)}
                        </div>
                      ) : null}
                    </div>
                    <span className="chip dim">{t("组长")}</span>
                  </div>
                ) : (
                  <div style={{ color: "var(--muted)" }}>{t("没有组长。")}</div>
                )}
                {memberships.filter((membership) => membership.agentId !== lead?.id).map((membership) => {
                  const agent = bootstrap?.agents.find((entry) => entry.id === membership.agentId);
                  return (
                    <div className="settings-member" key={membership.id}>
                      <Avatar name={agent?.name ?? "?"} color={agent?.color} />
                      <div className="settings-member-copy">
                        <strong>{agent?.name ?? membership.agentId}</strong>
                        <div className="settings-row-meta">{membership.duty || agent?.title || "—"}</div>
                        {membership.extraSkills.length > 0 ? (
                          <div className="skill-summary">
                            {membership.extraSkills.map((skill) => (
                              <span className="chip purple" key={skill}>{skill}</span>
                            ))}
                          </div>
                        ) : null}
                      </div>
                      <span className="chip dim">{membership.role === "lead" ? t("组长") : t("成员")}</span>
                    </div>
                  );
                })}
              </div>

              <div className="settings-panel settings-detail-block">
                <h3>{t("授予的技能（并集）")}</h3>
                <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                  {selected.grantedSkills.length === 0 ? (
                    <span style={{ color: "var(--muted)" }}>{t("没有单独授予，成员用自己的技能。")}</span>
                  ) : (
                    selected.grantedSkills.map((skill) => (
                      <span className="chip purple" key={skill}>
                        {skill}
                      </span>
                    ))
                  )}
                </div>
              </div>

              <div className="settings-panel settings-detail-block">
                <h3>{t("允许的工作区")}</h3>
                <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                  {selected.allowedWorkspaceIds.length === 0 ? (
                    <span style={{ color: "var(--muted)" }}>{t("不限制，按 Todo 的工作区来。")}</span>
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

              <div className="settings-panel settings-detail-block">
                <h3>{t("组规")}</h3>
                {selected.rules.length === 0 ? (
                  <div style={{ color: "var(--muted)" }}>{t("没有组规。M1 先靠组长的人设。")}</div>
                ) : (
                  <ul style={{ margin: 0, paddingLeft: 18, lineHeight: 1.7 }}>
                    {selected.rules.map((rule) => (
                      <li key={rule}>{rule}</li>
                    ))}
                  </ul>
                )}
              </div>
            </div>
          </div>
        ) : (
          <div className="settings-panel"><EmptyState icon="👥" title={t("还没有小组")} /></div>
        )}
      </SettingsPage>
      {creating || editingGroup ? (
        <GroupFormModal
          key={editingGroup?.id ?? "create"}
          group={editingGroup}
          onClose={() => {
            setCreating(false);
            setEditingId(null);
          }}
          onSaved={async (group) => {
            setCreating(false);
            setEditingId(null);
            setSelectedId(group.id);
            await refresh();
            toast(editingGroup ? t("小组已更新") : t("小组已创建"), "success");
          }}
        />
      ) : null}
    </>
  );
}

function GroupFormModal({
  group,
  onClose,
  onSaved,
}: {
  group?: Group;
  onClose: () => void;
  onSaved: (group: Group) => Promise<void>;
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
      .filter((membership) => membership.groupId === group?.id)
      .map((membership) => membership.agentId),
  );
  const [skills, setSkills] = useState<string[]>(group?.grantedSkills ?? []);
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
      const payload: CreateGroupParams = {
        name: name.trim(),
        emoji,
        description: description.trim(),
        leadAgentId: leadId,
        memberIds: memberIds.filter((id) => id !== leadId),
        grantedSkills: skills,
        allowedWorkspaceIds: workspaceIds,
      };
      const saved = group
        ? await rpc<Group>("group.update", {
            groupId: group.id,
            ...payload,
            rules: null,
          } satisfies UpdateGroupParams)
        : await rpc<Group>("group.create", payload);
      await onSaved(saved);
    } catch {
      // handled by rpc
    } finally {
      setSaving(false);
    }
  }

  return (
    <Modal
      title={group ? t("编辑小组") : t("新建小组")}
      onClose={onClose}
      footer={
        <>
          <button className="ghost-button" onClick={onClose}>
            {t("取消")}
          </button>
          <button className="primary-button" disabled={saving || !name.trim() || !leadId} onClick={() => void save()}>
            {saving ? (group ? t("保存中…") : t("创建中…")) : group ? t("保存") : t("创建")}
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
          <div className="field-label">{t("小组名")}</div>
          <input className="text-input" value={name} onChange={(event) => setName(event.target.value)} placeholder={t("推理优化")} />
        </div>
      </div>
      <div>
        <div className="field-label">{t("描述")}</div>
        <textarea className="textarea" value={description} onChange={(event) => setDescription(event.target.value)} />
      </div>
      <div>
        <div className="field-label" id="group-lead-label">{t("组长")}</div>
        <ChoiceSelect
          aria-labelledby="group-lead-label"
          value={leadId}
          options={agents.map((agent) => ({ value: agent.id, label: `${agent.name} · ${agent.title}` }))}
          onChange={setLeadId}
        />
      </div>
      <div>
        <div className="field-label" id="group-members-label">{t("成员（可多选）")}</div>
        <CheckboxChoices
          labelId="group-members-label"
          values={memberIds}
          options={agents
            .filter((agent) => agent.id !== leadId)
            .map((agent) => ({ value: agent.id, label: agent.name }))}
          onToggle={toggleMember}
        />
      </div>
      <div>
        <div className="field-label" id="group-skills-label">{t("授予的技能")}</div>
        <SkillPicker value={skills} onChange={setSkills} labelledBy="group-skills-label" />
      </div>
      {workspaces.length > 0 ? (
        <div>
          <div className="field-label" id="group-workspaces-label">{t("允许的工作区")}</div>
          <CheckboxChoices
            labelId="group-workspaces-label"
            values={workspaceIds}
            options={workspaces.map((workspace) => ({ value: workspace.id, label: workspace.name }))}
            onToggle={toggleWorkspace}
            emptyLabel={t("不限制")}
          />
        </div>
      ) : null}
    </Modal>
  );
}
