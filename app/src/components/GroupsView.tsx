import { t } from "../lib/i18n";
import { useState } from "react";
import type { Agent, CreateGroupParams, Group, UpdateGroupParams } from "../protocol";
import { useApp } from "../state";
import { runtimeLabel } from "../lib/format";
import { ChoiceSelect } from "./ChoiceControls";
import { MultiChoicePicker } from "./MultiChoicePicker";
import { SkillPicker } from "./SkillPicker";
import { SettingsEntityPanel, SettingsPage } from "./SettingsPage";
import { Avatar, EmptyState, Modal } from "./ui";

export function GroupsView() {
  const { bootstrap, rpc, refresh, toast } = useApp();
  const groups = bootstrap?.groups ?? [];
  const [selectedId, setSelectedId] = useState<string | null>(groups[0]?.id ?? null);
  const [creating, setCreating] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const selected = groups.find((group) => group.id === selectedId) ?? groups[0];
  const editingGroup = groups.find((group) => group.id === editingId);
  const memberships = bootstrap?.memberships ?? [];

  async function deleteGroup(group: Group) {
    if (!window.confirm(t("删除小组「{0}」？已归档会话会保留，但不再属于这个小组。", group.name))) return;
    try {
      await rpc("group.delete", { groupId: group.id });
      await refresh();
      setSelectedId((id) => id === group.id ? null : id);
      toast(t("小组已删除"), "success");
    } catch {
      // The RPC surfaces the error.
    }
  }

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
          <SettingsEntityPanel
            listLabel={t("小组列表")}
            items={groups.map((group) => {
              const count = memberships.filter((membership) => membership.groupId === group.id).length;
              return {
                id: group.id,
                name: group.name,
                subtitle: count === 1 ? t("1 位成员") : t("{0} 位成员", count),
                icon: group.emoji,
              };
            })}
            selectedId={selected.id}
            onSelect={setSelectedId}
            title={selected.name}
            subtitle={selected.description}
            action={<button className="ghost-button" type="button" onClick={() => setEditingId(selected.id)}>{t("编辑")}</button>}
            footer={<button className="settings-entity-delete" type="button" onClick={() => void deleteGroup(selected)}>{t("删除小组")}</button>}
          >
            <GroupDetails group={selected} />
          </SettingsEntityPanel>
        ) : (
          <div className="settings-panel"><EmptyState icon="team" title={t("还没有小组")} /></div>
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
            await refresh();
            setCreating(false);
            setEditingId(null);
            setSelectedId(group.id);
            toast(editingGroup ? t("小组已更新") : t("小组已创建"), "success");
          }}
        />
      ) : null}
    </>
  );
}

function GroupDetails({ group }: { group: Group }) {
  const { bootstrap } = useApp();
  const memberships = (bootstrap?.memberships ?? []).filter((membership) => membership.groupId === group.id);
  const leadMembership = memberships.find((membership) => membership.role === "lead");
  const lead = bootstrap?.agents.find((agent) => agent.id === group.leadAgentId);

  return (
    <>
      <section className="settings-entity-block">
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
          <div className="settings-row-meta">{t("没有组长。")}</div>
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
                    {membership.extraSkills.map((skill) => <span className="chip purple" key={skill}>{skill}</span>)}
                  </div>
                ) : null}
              </div>
              <span className="chip dim">{t(membership.role === "lead" ? "组长" : "成员")}</span>
            </div>
          );
        })}
      </section>

      <section className="settings-entity-block">
        <h3>{t("授予的技能（并集）")}</h3>
        {group.grantedSkills.length ? (
          <div className="skill-summary">
            {group.grantedSkills.map((skill) => <span className="chip purple" key={skill}>{skill}</span>)}
          </div>
        ) : (
          <div className="settings-row-meta">{t("没有单独授予，成员用自己的技能。")}</div>
        )}
      </section>

      <section className="settings-entity-block">
        <h3>{t("允许的工作区")}</h3>
        {group.allowedWorkspaceIds.length ? (
          <div className="skill-summary">
            {group.allowedWorkspaceIds.map((id) => {
              const workspace = bootstrap?.workspaces.find((entry) => entry.id === id);
              return <span className="chip" key={id}>⌥ {workspace?.name ?? id}</span>;
            })}
          </div>
        ) : (
          <div className="settings-row-meta">{t("不限制，按 Todo 的工作区来。")}</div>
        )}
      </section>

      <section className="settings-entity-block">
        <h3>{t("组规")}</h3>
        {group.rules.length ? (
          <ul className="group-rules">{group.rules.map((rule) => <li key={rule}>{rule}</li>)}</ul>
        ) : (
          <div className="settings-row-meta">{t("没有组规。M1 先靠组长的人设。")}</div>
        )}
      </section>
    </>
  );
}

export function GroupFormModal({
  group,
  initialAgent,
  onClose,
  onSaved,
}: {
  group?: Group;
  initialAgent?: Agent;
  onClose: () => void;
  onSaved: (group: Group) => Promise<void>;
}) {
  const { bootstrap, rpc } = useApp();
  const availableAgents = bootstrap?.agents ?? [];
  const agents = initialAgent && !availableAgents.some((agent) => agent.id === initialAgent.id)
    ? [...availableAgents, initialAgent]
    : availableAgents;
  const workspaces = bootstrap?.workspaces ?? [];
  const [name, setName] = useState(group?.name ?? (initialAgent ? t("{0}小组", initialAgent.name) : ""));
  const [emoji, setEmoji] = useState(group?.emoji ?? "🧠");
  const [description, setDescription] = useState(group?.description ?? "");
  const [leadId, setLeadId] = useState(group?.leadAgentId ?? initialAgent?.id ?? agents[0]?.id ?? "");
  const [memberIds, setMemberIds] = useState<string[]>(
    initialAgent ? [initialAgent.id] : (bootstrap?.memberships ?? [])
      .filter((membership) => membership.groupId === group?.id)
      .map((membership) => membership.agentId),
  );
  const [skills, setSkills] = useState<string[]>(group?.grantedSkills ?? []);
  const [workspaceIds, setWorkspaceIds] = useState<string[]>(
    group?.allowedWorkspaceIds ?? [],
  );
  const [saving, setSaving] = useState(false);
  const agentOptions = agents.map((agent) => {
    const namesakes = agents.filter((entry) => entry.id !== agent.id && entry.name === agent.name);
    const detail = agent.title || runtimeLabel[agent.runtime];
    const sameDetail = namesakes.some((entry) => (entry.title || runtimeLabel[entry.runtime]) === detail);
    const label = namesakes.length ? [agent.name, detail, sameDetail ? agent.id.slice(-6) : null].filter(Boolean).join(" · ") : agent.name;
    return {
      value: agent.id,
      label,
      description: [namesakes.length ? null : agent.title, runtimeLabel[agent.runtime], agent.model].filter(Boolean).join(" · "),
    };
  });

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
      width={720}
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
          options={agentOptions.map((agent) => ({ value: agent.value, label: `${agent.label} · ${agent.description}` }))}
          onChange={setLeadId}
        />
      </div>
      <div>
        <div className="field-label" id="group-members-label">{t("成员（可多选）")}</div>
        <MultiChoicePicker
          variant="tags"
          labelId="group-members-label"
          addLabel={t("添加成员")}
          searchLabel={t("搜索 Agent")}
          values={memberIds.filter((id) => id !== leadId)}
          options={agentOptions.filter((agent) => agent.value !== leadId)}
          onChange={(ids) => setMemberIds(memberIds.includes(leadId) ? [...ids, leadId] : ids)}
          disabled={saving}
        />
      </div>
      <div>
        <div className="field-label" id="group-skills-label">{t("授予的技能")}</div>
        <SkillPicker value={skills} onChange={setSkills} labelledBy="group-skills-label" disabled={saving} />
      </div>
      {workspaces.length > 0 || workspaceIds.length > 0 ? (
        <div>
          <div className="field-label" id="group-workspaces-label">{t("允许的工作区")}</div>
          <MultiChoicePicker
            variant="columns"
            labelId="group-workspaces-label"
            searchLabel={t("搜索工作区")}
            values={workspaceIds}
            options={workspaces.map((workspace) => ({ value: workspace.id, label: workspace.name, description: workspace.path }))}
            onChange={setWorkspaceIds}
            emptyLabel={t("留空时允许使用所有工作区")}
            disabled={saving}
          />
        </div>
      ) : null}
    </Modal>
  );
}
