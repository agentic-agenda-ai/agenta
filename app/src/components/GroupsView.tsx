import { t } from "../lib/i18n";
import { Fragment, useState } from "react";
import type { Agent, CreateGroupParams, Group, GroupMemberInput, GroupPermissions, Membership, UpdateGroupParams, UpdateMembershipParams } from "../protocol";
import { useApp } from "../state";
import { groupIsWorkspaceRestricted, runtimeLabel } from "../lib/format";
import { useAddWorkspace } from "../lib/useAddWorkspace";
import { AddAgentIcon, AddDirectoryIcon, AgentBadge, WorkspaceBadge } from "./choiceIcons";
import { AgentFormModal } from "./AgentsView";
import { ChoiceSelect, ToggleSwitch } from "./ChoiceControls";
import { MultiChoicePicker } from "./MultiChoicePicker";
import { SkillPicker } from "./SkillPicker";
import { groupContextPreview, groupPermissionSummary } from "../lib/groupContext";
import { SettingsDisclosure, SettingsEntityPanel, SettingsPage } from "./SettingsPage";
import { Avatar, EmptyState, Modal } from "./ui";

const DUTY_HINT = "10~20 字路由标签，如：主力编码与定向单测 / 只读对抗审查与排版 QA";

const GROUP_TEMPLATES: ReadonlyArray<{
  id: string;
  label: string;
  emoji: string;
  description: string;
  rules: string[];
  permissions: GroupPermissions;
}> = [
  {
    id: "delivery",
    label: "研发交付组",
    emoji: "🛠️",
    description: "组长拆解 Todo 并派工给成员实现，最后统一验收。",
    rules: ["组长负责拆解、派活和验收。", "改动完成后先跑相关测试，再提交验收。"],
    permissions: { canWrite: true, canNetwork: true, canRunCommands: true },
  },
  {
    id: "review",
    label: "代码审查组",
    emoji: "🔍",
    description: "只读审查改动与风险，不直接改写代码。",
    rules: ["只做只读审查、边界分析与风险标注。", "重点核对回归风险与测试充分性。"],
    permissions: { canWrite: false, canNetwork: false, canRunCommands: true },
  },
  {
    id: "research",
    label: "研究分析组",
    emoji: "🔬",
    description: "多成员并行调研并汇总结论。",
    rules: ["先明确调研问题与范围，再分工查证并沉淀结论。"],
    permissions: { canWrite: false, canNetwork: true, canRunCommands: false },
  },
];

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
        wide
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
  const { bootstrap, rpc, refresh, toast } = useApp();
  const [editingDuty, setEditingDuty] = useState<{ membershipId: string; duty: string } | null>(null);
  const [savingDuty, setSavingDuty] = useState(false);
  const memberships = (bootstrap?.memberships ?? []).filter((membership) => membership.groupId === group.id);
  const leadMembership = memberships.find((membership) => membership.agentId === group.leadAgentId);
  const lead = bootstrap?.agents.find((agent) => agent.id === group.leadAgentId);
  const restrictedWorkspaces = groupIsWorkspaceRestricted(group);

  async function saveDuty(membership: Membership) {
    if (!editingDuty || editingDuty.membershipId !== membership.id || savingDuty) return;
    setSavingDuty(true);
    try {
      await rpc("membership.update", {
        membershipId: membership.id,
        duty: editingDuty.duty.trim(),
      } satisfies UpdateMembershipParams);
      setEditingDuty(null);
      await refresh();
      toast(t("职责已更新"), "success");
    } catch {
      // handled by rpc
    } finally {
      setSavingDuty(false);
    }
  }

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
                {leadMembership?.duty?.trim() || t("未配置组内职责")}
              </div>
              {leadMembership && editingDuty?.membershipId === leadMembership.id ? (
                <div className="member-duty-edit">
                  <input
                    className="text-input"
                    value={editingDuty.duty}
                    onChange={(event) => setEditingDuty({ membershipId: leadMembership.id, duty: event.target.value })}
                    placeholder={t(DUTY_HINT)}
                  />
                  <button className="primary-button" type="button" disabled={savingDuty} onClick={() => void saveDuty(leadMembership)}>
                    {t(savingDuty ? "保存中…" : "保存")}
                  </button>
                  <button className="ghost-button" type="button" disabled={savingDuty} onClick={() => setEditingDuty(null)}>
                    {t("取消")}
                  </button>
                </div>
              ) : null}
              {leadMembership?.extraSkills.length ? (
                <div className="skill-summary">
                  {leadMembership.extraSkills.map((skill) => <span className="chip purple" key={skill}>{skill}</span>)}
                </div>
              ) : null}
            </div>
            {leadMembership && editingDuty?.membershipId !== leadMembership.id ? (
              <button
                className="ghost-button"
                type="button"
                onClick={() => setEditingDuty({ membershipId: leadMembership.id, duty: leadMembership.duty })}
              >
                {t("改职责")}
              </button>
            ) : null}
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
                <div className="settings-row-meta">{membership.duty?.trim() || t("未配置组内职责（组长仅按名称与模型派工）")}</div>
                {editingDuty?.membershipId === membership.id ? (
                  <div className="member-duty-edit">
                    <input
                      className="text-input"
                      value={editingDuty.duty}
                      onChange={(event) => setEditingDuty({ membershipId: membership.id, duty: event.target.value })}
                      placeholder={t(DUTY_HINT)}
                    />
                    <button className="primary-button" type="button" disabled={savingDuty} onClick={() => void saveDuty(membership)}>
                      {t(savingDuty ? "保存中…" : "保存")}
                    </button>
                    <button className="ghost-button" type="button" disabled={savingDuty} onClick={() => setEditingDuty(null)}>
                      {t("取消")}
                    </button>
                  </div>
                ) : null}
                {membership.extraSkills.length > 0 ? (
                  <div className="skill-summary">
                    {membership.extraSkills.map((skill) => <span className="chip purple" key={skill}>{skill}</span>)}
                  </div>
                ) : null}
              </div>
              {editingDuty?.membershipId !== membership.id ? (
                <button
                  className="ghost-button"
                  type="button"
                  onClick={() => setEditingDuty({ membershipId: membership.id, duty: membership.duty })}
                >
                  {t("改职责")}
                </button>
              ) : null}
              <span className="chip dim">{t(membership.role === "lead" ? "组长" : "成员")}</span>
            </div>
          );
        })}
      </section>

      <SettingsDisclosure label={t("查看实际注入上下文")} summary={t("组长视角")}>
        <pre className="group-context-preview">{groupContextPreview(group, memberships, bootstrap?.agents ?? [])}</pre>
        <div className="field-label">{t("实际权限（单独生效，不写入提示词）")}</div>
        <dl className="settings-data">
          {memberships.map(m => {
            const agent = bootstrap?.agents.find(a => a.id === m.agentId);
            if (!agent) return null;
            const access = groupPermissionSummary(agent, group);
            return <Fragment key={m.id}>
              <dt>{agent.name}</dt>
              <dd>{[
                t(access.canWrite ? "可写文件" : "只读"),
                t(access.canRunCommands ? "可执行命令" : "禁止执行命令"),
                t(access.canNetwork ? "可联网" : "禁止联网"),
              ].join(" · ")}</dd>
            </Fragment>;
          })}
        </dl>
      </SettingsDisclosure>

      <section className="settings-entity-block">
        <h3>{t("权限上限（与成员取交集）")}</h3>
        <dl className="settings-data">
          <dt>{t("写文件")}</dt>
          <dd>{t(group.permissions.canWrite ? "允许" : "只读")}</dd>
          <dt>{t("执行命令")}</dt>
          <dd>{t(group.permissions.canRunCommands ? "允许" : "禁止")}</dd>
          <dt>{t("网络")}</dt>
          <dd>{t(group.permissions.canNetwork ? "允许" : "禁止")}</dd>
        </dl>
        <p className="agent-permission-note settings-row-meta">{t("小组权限只收紧不放宽：成员实际权限 = Agent 权限 ∩ 小组权限。")}</p>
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
        ) : restrictedWorkspaces ? (
          <div className="settings-row-meta" style={{ color: "var(--text-warning)" }}>
            {t("已限制工作区（当前 0 个可用，已禁止访问）")}
          </div>
        ) : (
          <div className="settings-row-meta">{t("不限制，按 Todo 的工作区来。")}</div>
        )}
      </section>

      <section className="settings-entity-block">
        <h3>{t("组规")}<span className="role-scope">{t("注入全组")}</span></h3>
        {group.rules.some(rule => rule.trim()) ? (
          <ul className="group-rules">{group.rules.map((rule, index) => rule.trim() && <li key={index}>{rule.trim()}</li>)}</ul>
        ) : (
          <div className="settings-row-meta">{t("暂无组规。点击「编辑」可设置全组共享的协作流程与环境红线。")}</div>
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
  const { bootstrap, rpc, refresh, toast } = useApp();
  const [creatingAgentFor, setCreatingAgentFor] = useState<"lead" | "member" | null>(null);
  const availableAgents = bootstrap?.agents ?? [];
  const agents = initialAgent && !availableAgents.some((agent) => agent.id === initialAgent.id)
    ? [...availableAgents, initialAgent]
    : availableAgents;
  const { canAddDirectory, addingDirectory, addWorkspace, mergeWorkspaces } = useAddWorkspace();
  const workspaces = mergeWorkspaces(bootstrap?.workspaces ?? []);
  const existingMemberships = (bootstrap?.memberships ?? []).filter(
    (membership) => membership.groupId === group?.id,
  );
  const [templateId, setTemplateId] = useState<string | null>(null);
  const [name, setName] = useState(group?.name ?? (initialAgent ? t("{0}小组", initialAgent.name) : ""));
  const [emoji, setEmoji] = useState(group?.emoji ?? "🧠");
  const [description, setDescription] = useState(group?.description ?? "");
  const [leadId, setLeadId] = useState(group?.leadAgentId ?? initialAgent?.id ?? agents[0]?.id ?? "");
  const [memberIds, setMemberIds] = useState<string[]>(
    initialAgent
      ? [initialAgent.id]
      : existingMemberships.map((membership) => membership.agentId),
  );
  // Store drafts by Agent ID so changing the lead never assigns the previous lead's duty.
  const [duties, setDuties] = useState<Record<string, string>>(() =>
    Object.fromEntries(existingMemberships.map(m => [m.agentId, m.duty])),
  );
  const leadDuty = duties[leadId] ?? t("组长：拆解、执行、验收");
  function addMembers(ids: string[], created?: Agent) {
    setMemberIds(memberIds.includes(leadId) ? [...ids, leadId] : ids);
    setDuties(previous => {
      const next = { ...previous };
      for (const id of ids) {
        if (Object.hasOwn(previous, id)) continue;
        const agent = created?.id === id ? created : agents.find(entry => entry.id === id);
        const title = agent?.title?.trim();
        next[id] = title && title !== "Agent" ? title : "";
      }
      return next;
    });
  }
  const [permissions, setPermissions] = useState<GroupPermissions>(
    group?.permissions ?? { canWrite: true, canNetwork: true, canRunCommands: true },
  );
  const [rulesText, setRulesText] = useState(
    group ? group.rules.join("\n") : t("组长负责拆解、派活和验收。"),
  );
  const [skills, setSkills] = useState<string[]>(group?.grantedSkills ?? []);
  const [workspaceIds, setWorkspaceIds] = useState<string[]>(
    group?.allowedWorkspaceIds ?? [],
  );
  const [allowAll, setAllowAll] = useState(false);
  const restrictedEmpty = group?.restrictWorkspaces && !group.allowedWorkspaceIds.length && !workspaceIds.length;
  const [saving, setSaving] = useState(false);
  const nonLeadMemberIds = memberIds.filter((id) => id !== leadId);
  const agentOptions = agents.map((agent) => {
    const namesakes = agents.filter((entry) => entry.id !== agent.id && entry.name === agent.name);
    const detail = agent.title || runtimeLabel[agent.runtime];
    const sameDetail = namesakes.some((entry) => (entry.title || runtimeLabel[entry.runtime]) === detail);
    const label = namesakes.length ? [agent.name, detail, sameDetail ? agent.id.slice(-6) : null].filter(Boolean).join(" · ") : agent.name;
    return {
      value: agent.id,
      label,
      description: [namesakes.length ? null : agent.title, runtimeLabel[agent.runtime], agent.model].filter(Boolean).join(" · "),
      icon: <AgentBadge name={agent.name} color={agent.color} />,
    };
  });

  function applyTemplate(preset: (typeof GROUP_TEMPLATES)[number]) {
    setTemplateId(preset.id);
    setEmoji(preset.emoji);
    if (!description.trim() || GROUP_TEMPLATES.some((entry) => t(entry.description) === description.trim())) {
      setDescription(t(preset.description));
    }
    setRulesText(preset.rules.map((rule) => t(rule)).join("\n"));
    setPermissions({ ...preset.permissions });
  }

  async function save() {
    if (!name.trim() || !leadId) return;
    setSaving(true);
    try {
      const parsedRules = rulesText
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);
      const structuredMembers: GroupMemberInput[] = nonLeadMemberIds.map((agentId) => ({
        agentId,
        duty: (duties[agentId] ?? "").trim(),
      }));
      const payload: CreateGroupParams = {
        name: name.trim(),
        emoji,
        description: description === group?.description ? null : description.trim(),
        leadAgentId: leadId,
        memberIds: nonLeadMemberIds,
        members: structuredMembers,
        leadDuty: leadDuty.trim(),
        grantedSkills: skills,
        allowedWorkspaceIds: workspaceIds,
        rules: parsedRules,
        permissions,
      };
      const saved = group
        ? await rpc<Group>("group.update", {
            groupId: group.id,
            ...payload,
            rules: rulesText === group.rules.join("\n") ? null : parsedRules,
            allowedWorkspaceIds: restrictedEmpty && !allowAll ? null : workspaceIds,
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
    <>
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
      {!group ? (
        <div>
          <div className="field-label">{t("协作模板（可选）")}</div>
          <div className="template-pills">
            {GROUP_TEMPLATES.map((preset) => (
              <button
                key={preset.id}
                type="button"
                className={`template-pill${templateId === preset.id ? " active" : ""}`}
                onClick={() => applyTemplate(preset)}
              >
                {preset.emoji} {t(preset.label)}
              </button>
            ))}
          </div>
        </div>
      ) : null}
      <div className="form-row-2">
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
        <label className="field-label" htmlFor="group-description">{t("小组简介（可选，仅展示）")}</label>
        <input id="group-description" className="text-input" value={description}
          placeholder={t("仅界面展示，不注入模型")} onChange={event => setDescription(event.target.value)} />
      </div>
      <div className="form-row-2">
        <div>
          <div className="field-label" id="group-lead-label">{t("组长")}</div>
          <ChoiceSelect
            aria-labelledby="group-lead-label"
            value={leadId}
            actions={[{
              id: "create-agent",
              label: t("新建 Agent…"),
              icon: <AddAgentIcon />,
              disabled: saving,
              onSelect: () => setCreatingAgentFor("lead"),
            }]}
            options={agentOptions.map((agent) => ({
              value: agent.value,
              label: agent.label,
              detail: agent.description,
              icon: agent.icon,
            }))}
            onChange={setLeadId}
          />
        </div>
        <div>
          <label className="field-label" htmlFor="group-lead-duty">{t("组长职责")}<span className="role-scope">{t("注入组长派工清单")}</span></label>
          <input
            id="group-lead-duty"
            className="text-input"
            value={leadDuty}
            onChange={(event) => setDuties({ ...duties, [leadId]: event.target.value })}
            placeholder={t(DUTY_HINT)}
          />
        </div>
      </div>
      <div>
        <div className="field-label" id="group-members-label">{t("成员（可多选）")}</div>
        <MultiChoicePicker
          variant="tags"
          labelId="group-members-label"
          addLabel={t("添加成员")}
          searchLabel={t("搜索 Agent")}
          values={nonLeadMemberIds}
          options={agentOptions.filter((agent) => agent.value !== leadId)}
          actions={[{
            id: "create-agent",
            label: t("新建 Agent…"),
            icon: <AddAgentIcon />,
            disabled: saving,
            onSelect: () => setCreatingAgentFor("member"),
          }]}
          onChange={ids => addMembers(ids)}
          disabled={saving}
        />
        {nonLeadMemberIds.length > 0 ? (
          <div className="member-duty-list">
            <div className="field-label">{t("成员职责")}<span className="role-scope">{t("注入组长派工清单")}</span></div>
            {nonLeadMemberIds.map((agentId) => {
              const member = agents.find((entry) => entry.id === agentId);
              return (
                <div className="member-duty-row" key={agentId}>
                  <span className="settings-row-meta">{member?.name ?? agentId}</span>
                  <input
                    className="text-input"
                    aria-label={t("{0} 职责", member?.name ?? agentId)}
                    value={duties[agentId] ?? ""}
                    onChange={(event) =>
                      setDuties((prev) => ({ ...prev, [agentId]: event.target.value }))
                    }
                    placeholder={t(DUTY_HINT)}
                  />
                </div>
              );
            })}
          </div>
        ) : null}
      </div>
      <div>
        <div className="field-label">{t("权限上限")}</div>
        <label className="skill-row">
          <span className="skill-row-text">
            <span>{t("允许写文件")}</span>
            <span className="skill-note">{t("小组权限只收紧不放宽：成员实际权限 = Agent 权限 ∩ 小组权限。")}</span>
          </span>
          <ToggleSwitch checked={permissions.canWrite} disabled={saving} onChange={(canWrite) => setPermissions((prev) => ({ ...prev, canWrite }))} />
        </label>
        <label className="skill-row">
          <span className="skill-row-text">
            <span>{t("允许执行命令")}</span>
          </span>
          <ToggleSwitch checked={permissions.canRunCommands} disabled={saving} onChange={(canRunCommands) => setPermissions((prev) => ({ ...prev, canRunCommands }))} />
        </label>
        <label className="skill-row">
          <span className="skill-row-text">
            <span>{t("允许访问网络")}</span>
          </span>
          <ToggleSwitch checked={permissions.canNetwork} disabled={saving} onChange={(canNetwork) => setPermissions((prev) => ({ ...prev, canNetwork }))} />
        </label>
      </div>
      <div>
        <label className="field-label" htmlFor="group-rules">{t("组规（每行一条）")}<span className="role-scope">{t("注入全组")}</span></label>
        <textarea
          id="group-rules"
          className="textarea"
          value={rulesText}
          onChange={(event) => setRulesText(event.target.value)}
          placeholder={t("每行一条：团队协作流程、验收门禁与环境红线（例如：禁止自写自审；全量测试走远程开发机）")}
        />
      </div>
      <div>
        <div className="field-label" id="group-skills-label">{t("授予的技能")}</div>
        <SkillPicker value={skills} onChange={setSkills} labelledBy="group-skills-label" disabled={saving} />
      </div>
      {workspaces.length > 0 || workspaceIds.length > 0 || group?.restrictWorkspaces || canAddDirectory ? (
        <div>
          <div className="field-label" id="group-workspaces-label">{t("允许的工作区")}</div>
          <MultiChoicePicker
            variant="columns"
            labelId="group-workspaces-label"
            searchLabel={t("搜索工作区")}
            values={workspaceIds}
            options={workspaces.map((workspace) => ({
              value: workspace.id,
              label: workspace.name,
              description: workspace.path,
              icon: <WorkspaceBadge name={workspace.name} />,
            }))}
            actions={canAddDirectory ? [{
              id: "add-directory",
              label: t("添加执行目录…"),
              icon: <AddDirectoryIcon />,
              disabled: saving || addingDirectory,
              onSelect: () => void addWorkspace((workspace) =>
                setWorkspaceIds((prev) => (prev.includes(workspace.id) ? prev : [...prev, workspace.id]))),
            }] : undefined}
            onChange={setWorkspaceIds}
            emptyLabel={t(restrictedEmpty && !allowAll ? "已限制工作区（当前 0 个可用，已禁止访问）" : "留空时允许使用所有工作区")}
            disabled={saving}
          />
          {restrictedEmpty ? (
            <label className="skill-row">
              <span>{t("解除原有工作区限制，允许使用所有工作区")}</span>
              <ToggleSwitch checked={allowAll} onChange={setAllowAll} disabled={saving} />
            </label>
          ) : null}
        </div>
      ) : null}
      </Modal>
      {creatingAgentFor ? (
        <AgentFormModal
          onClose={() => setCreatingAgentFor(null)}
          onSaved={async (created) => {
            await refresh();
            if (creatingAgentFor === "lead") {
              setLeadId(created.id);
            } else {
              addMembers([...nonLeadMemberIds, created.id], created);
            }
            setCreatingAgentFor(null);
            toast(t("Agent 已创建"), "success");
          }}
        />
      ) : null}
    </>
  );
}
