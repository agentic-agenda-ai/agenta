import { t } from "../lib/i18n";
import { useLayoutEffect, useRef, useState } from "react";
import type { AddGroupMemberParams, Agent, ApprovalReviewer, CreateAgentParams, Effort, Group, RuntimeKind } from "../protocol";
import { useApp } from "../state";
import { approvalReviewerLabel, effortLabel, runtimeLabel } from "../lib/format";
import { ChoiceSelect } from "./ChoiceControls";
import { EditAgentSkillsModal } from "./EditAgentSkillsModal";
import { EditBotModal } from "./EditBotModal";
import { GroupFormModal } from "./GroupsView";
import { Avatar, EmptyState, Modal } from "./ui";
import { SettingsDisclosure, SettingsEntityPanel, SettingsPage } from "./SettingsPage";
import { SpaceWorkerSettings } from "./SpaceWorkerSettings";

export function AgentsView({ initialWorkerAgentId, onOpenSession }: {
  initialWorkerAgentId?: string;
  onOpenSession: (sessionId: string) => void;
}) {
  const { bootstrap, rpc, refresh, toast } = useApp();
  const agents = bootstrap?.agents ?? [];
  const [selectedId, setSelectedId] = useState<string | null>(initialWorkerAgentId ?? null);
  const workerPanel = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (initialWorkerAgentId) workerPanel.current?.scrollIntoView({ block: "start" });
  }, [initialWorkerAgentId]);
  const [creating, setCreating] = useState(false);
  const [editingAgentId, setEditingAgentId] = useState<string | null>(null);
  const [editingSkillsId, setEditingSkillsId] = useState<string | null>(null);
  const [editingBotId, setEditingBotId] = useState<string | null>(null);
  const [groupSetup, setGroupSetup] = useState<{ agent: Agent; creating: boolean }>();
  const selected = agents.find((agent) => agent.id === selectedId)
    ?? agents.find((agent) => agent.id === bootstrap?.settings.defaultAgentId)
    ?? agents[0];
  const editingAgent = agents.find((agent) => agent.id === editingAgentId);
  const editingSkills = agents.find((agent) => agent.id === editingSkillsId);
  const editingBot = agents.find((agent) => agent.id === editingBotId);

  async function deleteAgent(agent: Agent) {
    if (bootstrap?.groups.some((group) => group.leadAgentId === agent.id)) {
      toast(t("这个 Agent 还是小组组长，先更换组长"), "error");
      return;
    }
    if (!window.confirm(t("删除 Agent「{0}」？已归档会话和对应 worktree 也会被清理。", agent.name))) return;
    try {
      await rpc("agent.delete", { agentId: agent.id });
      await refresh();
      setSelectedId((id) => id === agent.id ? null : id);
      toast(t("Agent 已删除"), "success");
    } catch {
      // The RPC surfaces the error.
    }
  }

  return (
    <>
      <SettingsPage
        title={t("Agent 库")}
        subtitle={t("Agent = 运行时 + 模型 + 人设 + 技能 + 权限。小组和 Bot 都只是引用它。")}
        action={(
          <button className="primary-button" onClick={() => setCreating(true)}>{t("＋ 新建 Agent")}</button>
        )}
      >
        {selected ? (
          <SettingsEntityPanel
            listLabel={t("Agent 列表")}
            items={agents.map((agent) => ({
              id: agent.id,
              name: agent.name,
              subtitle: `${runtimeLabel[agent.runtime]} · ${agent.model}`,
              icon: <Avatar name={agent.name} color={agent.color} />,
            }))}
            selectedId={selected.id}
            onSelect={setSelectedId}
            title={selected.name}
            subtitle={[selected.title, runtimeLabel[selected.runtime], selected.model, t(effortLabel[selected.effort])].filter(Boolean).join(" · ")}
            action={<button className="ghost-button" type="button" onClick={() => setEditingAgentId(selected.id)}>{t("编辑")}</button>}
            footer={<button className="settings-entity-delete" type="button" onClick={() => void deleteAgent(selected)}>{t("删除 Agent")}</button>}
          >
            <AgentDetails
              agent={selected}
              editSkills={() => setEditingSkillsId(selected.id)}
              editBot={() => setEditingBotId(selected.id)}
              editGroups={(creating) => setGroupSetup({ agent: selected, creating })}
            />
            {!window.agenta?.remoteId ? (
              <div ref={workerPanel}>
                <SpaceWorkerSettings key={selected.id} agent={selected} onOpenSession={onOpenSession} />
              </div>
            ) : null}
          </SettingsEntityPanel>
        ) : (
          <div className="settings-panel"><EmptyState icon="agent" title={t("还没有 Agent")} /></div>
        )}
      </SettingsPage>
      {editingSkills ? (
        <EditAgentSkillsModal
          key={editingSkills.id}
          agent={editingSkills}
          onClose={() => setEditingSkillsId(null)}
          onSaved={async () => {
            setEditingSkillsId(null);
            await refresh();
            toast(t("Agent 已更新"), "success");
          }}
        />
      ) : null}
      {editingBot ? (
        <EditBotModal
          key={editingBot.id}
          agent={editingBot}
          onClose={() => setEditingBotId(null)}
          onSaved={async () => {
            setEditingBotId(null);
            await refresh();
            toast(t("Bot 绑定已更新"), "success");
          }}
        />
      ) : null}
      {creating || editingAgent ? (
        <AgentFormModal
          key={editingAgent?.id ?? "create"}
          agent={editingAgent}
          onClose={() => {
            setCreating(false);
            setEditingAgentId(null);
          }}
          onSaved={async (agent) => {
            setCreating(false);
            setEditingAgentId(null);
            setSelectedId(agent.id);
            if (!editingAgent) setGroupSetup({ agent, creating: false });
            toast(editingAgent ? t("Agent 已更新") : t("Agent 已创建"), "success");
            await refresh();
          }}
        />
      ) : null}
      {groupSetup ? groupSetup.creating ? (
        <GroupFormModal
          initialAgent={groupSetup.agent}
          onClose={() => setGroupSetup(undefined)}
          onSaved={async () => {
            setGroupSetup(undefined);
            toast(t("小组已创建"), "success");
            await refresh();
          }}
        />
      ) : (
        <JoinAgentGroupModal
          agent={groupSetup.agent}
          onClose={() => setGroupSetup(undefined)}
          onCreate={() => setGroupSetup({ ...groupSetup, creating: true })}
          onJoined={async (group) => {
            setGroupSetup(undefined);
            toast(t("已加入「{0}」", group.name), "success");
            await refresh();
          }}
        />
      ) : null}
    </>
  );
}

function AgentDetails({ agent, editSkills, editBot, editGroups }: {
  agent: Agent;
  editSkills: () => void;
  editBot: () => void;
  editGroups: (creating: boolean) => void;
}) {
  const { bootstrap } = useApp();
  const { bot, permissions, skillIsolation } = agent;
  const memberships = (bootstrap?.memberships ?? []).filter((entry) => entry.agentId === agent.id);
  const canJoinGroup = bootstrap?.groups.some((group) => !memberships.some((entry) => entry.groupId === group.id));
  const botGroupName = bot?.groupId
    ? bootstrap?.groups.find((group) => group.id === bot.groupId)?.name ?? t("当前小组不可用")
    : t("默认小组");

  return (
    <>
      <div className="settings-entity-block">
        <h3>{t("人设")}</h3>
        <div className="settings-detail-text">{agent.description || t("还没有描述。")}</div>
      </div>
      {agent.runtime === "codex" ? (
        <div className="settings-entity-block">
          <h3>{t("默认审批方式")}</h3>
          <div className="settings-detail-text">{t(approvalReviewerLabel[agent.approvalReviewer])}</div>
          <p className="settings-row-meta">{t("新建会话时沿用；单个会话可以在对话里改。")}</p>
        </div>
      ) : null}
      {agent.systemPrompt ? (
        <SettingsDisclosure label={t("系统提示词")}>
          <div className="settings-detail-text">{agent.systemPrompt}</div>
        </SettingsDisclosure>
      ) : null}
      <SettingsDisclosure label={t("权限")}>
        <dl className="settings-data">
          <dt>{t("写文件")}</dt>
          <dd>{t(permissions.canWrite ? "允许" : "只读")}</dd>
          <dt>{t("网络")}</dt>
          <dd>{t(permissions.canNetwork ? "允许" : "禁止")}</dd>
          <dt>{t("执行命令")}</dt>
          <dd>{t(permissions.canRunCommands ? "允许" : "禁止")}</dd>
          <dt>{t("机器")}</dt>
          <dd>{permissions.allowedMachines.map((machine) => machine === "local" ? t("本机") : machine).join("、") || t("本机")}</dd>
        </dl>
        <p className="agent-permission-note settings-row-meta">{t("小组可进一步收紧这些权限。")}</p>
      </SettingsDisclosure>
      <div className="settings-entity-block agent-setting-action">
        <div>
          <h3>{t("技能隔离")}</h3>
          <div className="settings-row-meta">
            {t(skillIsolation ? "已开启" : "已关闭 · 跟随运行时默认技能")}
          </div>
          {agent.skills.length ? (
            <div className="skill-summary">
              {!skillIsolation ? <span className="skill-note">{t("已保留的选择")}</span> : null}
              {agent.skills.map((skill) => <span className="chip purple" key={skill}>{skill}</span>)}
            </div>
          ) : skillIsolation ? (
            <div className="settings-row-meta">{t("未选择个人技能")}</div>
          ) : null}
        </div>
        <button className="ghost-button" onClick={editSkills}>{t("编辑技能")}</button>
      </div>
      <div className="settings-entity-block agent-setting-action">
        <div>
          <h3>{t("飞书 Bot")}</h3>
          {bot ? (
            <dl className="settings-data agent-bot-data">
              <dt>{t("飞书 profile")}</dt>
              <dd>{bot.larkProfile}</dd>
              <dt>{t("路由")}</dt>
              <dd>
                {bot.routeTo === "self_"
                  ? t("自己处理")
                  : bot.routeTo === "group" ? t("交给 {0}", botGroupName) : t("交给 Router")}
              </dd>
              <dt>{t("仅响应")}</dt>
              <dd>{bot.ownerOpenId || t("未配置（消息会被忽略）")}</dd>
            </dl>
          ) : (
            <div className="settings-row-meta">{t("绑定 Bot 后，Agent 可以接收飞书消息。")}</div>
          )}
        </div>
        <button className="ghost-button" onClick={editBot}>
          {t(bot ? "编辑绑定" : "绑定飞书 Bot")}
        </button>
      </div>
      <div className="settings-entity-block">
        <div className="agent-setting-action">
          <div>
            <h3>{t("所在小组")}</h3>
            {!memberships.length ? <div className="settings-row-meta">{t("还没有加入小组。")}</div> : null}
          </div>
          <button className="ghost-button" type="button" onClick={() => editGroups(!canJoinGroup)}>
            {t(canJoinGroup ? "加入小组" : "新建小组")}
          </button>
        </div>
        {memberships.map((membership) => {
          const group = bootstrap?.groups.find((entry) => entry.id === membership.groupId);
          return (
            <div className="settings-member" key={membership.id}>
              <div className="settings-member-copy">
                <strong>{group?.emoji} {group?.name ?? membership.groupId}</strong>
                {membership.duty ? <div className="settings-row-meta">{membership.duty}</div> : null}
                {membership.extraSkills.length > 0 ? (
                  <div className="settings-row-meta">{t("额外技能")} · {membership.extraSkills.join("、")}</div>
                ) : null}
              </div>
              <span className="chip dim">{t(membership.role === "lead" ? "组长" : "成员")}</span>
            </div>
          );
        })}
      </div>
    </>
  );
}

function JoinAgentGroupModal({ agent, onClose, onCreate, onJoined }: {
  agent: Agent;
  onClose: () => void;
  onCreate: () => void;
  onJoined: (group: Group) => Promise<void>;
}) {
  const { bootstrap, rpc } = useApp();
  const [groupId, setGroupId] = useState("");
  const [saving, setSaving] = useState(false);
  const joined = new Set(bootstrap?.memberships.filter((entry) => entry.agentId === agent.id).map((entry) => entry.groupId));
  const groups = (bootstrap?.groups ?? []).filter((group) => !joined.has(group.id));
  const selected = groups.find((group) => group.id === groupId);
  const close = () => { if (!saving) onClose(); };

  async function join() {
    if (!selected || saving) return;
    setSaving(true);
    try {
      const params: AddGroupMemberParams = { groupId: selected.id, agentId: agent.id };
      await rpc("group.addMember", params);
      await onJoined(selected);
    } catch {
      // The RPC surfaces the error.
    } finally {
      setSaving(false);
    }
  }

  return (
    <Modal
      title={t("加入小组 · {0}", agent.name)}
      onClose={close}
      footer={
        <>
          <button className="ghost-button" type="button" disabled={saving} onClick={close}>{t("稍后")}</button>
          <button className={groups.length ? "ghost-button" : "primary-button"} type="button" disabled={saving} onClick={onCreate}>
            {t("新建小组")}
          </button>
          {groups.length ? (
            <button className="primary-button" type="button" disabled={!selected || saving} onClick={() => void join()}>
              {t(saving ? "保存中…" : "加入小组")}
            </button>
          ) : null}
        </>
      }
    >
      {groups.length ? (
        <div>
          <label className="field-label" htmlFor="join-agent-group">{t("小组")}</label>
          <ChoiceSelect
            id="join-agent-group"
            value={selected?.id ?? ""}
            options={[
              { value: "", label: t("选择小组") },
              ...groups.map((group) => ({ value: group.id, label: `${group.emoji} ${group.name}` })),
            ]}
            onChange={setGroupId}
            disabled={saving}
          />
        </div>
      ) : (
        <div className="settings-detail-text">{t("暂无可加入的小组。可以为这个 Agent 新建一个小组。")}</div>
      )}
    </Modal>
  );
}

function AgentFormModal({
  agent,
  onClose,
  onSaved,
}: {
  agent?: Agent;
  onClose: () => void;
  onSaved: (agent: Agent) => Promise<void>;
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
  const [approvalReviewer, setApprovalReviewer] = useState<ApprovalReviewer>(
    agent?.approvalReviewer ?? "user",
  );
  const [systemPrompt, setSystemPrompt] = useState(agent?.systemPrompt ?? "");
  const [saving, setSaving] = useState(false);

  const selectedRuntime = runtimes.find((entry) => entry.kind === runtime);
  const runtimeOptions = runtimes.map((entry) => ({ value: entry.kind, label: runtimeLabel[entry.kind] }));
  if (agent && runtime === agent.runtime && !selectedRuntime) {
    runtimeOptions.unshift({ value: runtime, label: t("{0}（当前不可用）", runtimeLabel[runtime]) });
  }
  const modelOptions = (selectedRuntime?.models ?? []).map((entry) => ({ value: entry.id, label: entry.name }));
  if (model && modelOptions.length > 0 && !modelOptions.some((entry) => entry.value === model)) {
    modelOptions.unshift({ value: model, label: model });
  }

  function changeRuntime(kind: RuntimeKind) {
    setRuntime(kind);
    const info = runtimes.find((entry) => entry.kind === kind);
    const preferred = info?.models.find((entry) => entry.isDefault) ?? info?.models[0];
    setModel(preferred?.id ?? "");
  }

  async function save() {
    if (!name.trim() || !model.trim()) return;
    setSaving(true);
    try {
      const payload: Omit<CreateAgentParams, "skills" | "skillIsolation"> = {
        name: name.trim(),
        title: title.trim() || "Agent",
        description: description.trim(),
        runtime,
        model: model.trim(),
        effort,
        approvalReviewer: runtime === "codex" ? approvalReviewer : "user",
        systemPrompt: systemPrompt.trim(),
      };
      const saved = agent
        ? await rpc<Agent>("agent.update", { agentId: agent.id, ...payload })
        : await rpc<Agent>("agent.create", payload);
      await onSaved(saved);
    } catch {
      // handled by rpc
    } finally {
      setSaving(false);
    }
  }

  return (
    <Modal
      title={agent ? t("编辑 Agent") : t("新建 Agent")}
      onClose={onClose}
      footer={
        <>
          <button className="ghost-button" onClick={onClose}>
            {t("取消")}
          </button>
          <button className="primary-button" disabled={saving || !name.trim() || !model.trim()} onClick={() => void save()}>
            {saving ? (agent ? t("保存中…") : t("创建中…")) : agent ? t("保存") : t("创建")}
          </button>
        </>
      }
    >
      <div className="row-2">
        <div>
          <div className="field-label">{t("名称")}</div>
          <input className="text-input" value={name} onChange={(event) => setName(event.target.value)} placeholder={t("例如：小研")} />
        </div>
        <div>
          <div className="field-label">{t("一句话定位")}</div>
          <input className="text-input" value={title} onChange={(event) => setTitle(event.target.value)} placeholder={t("推理优化工程师")} />
        </div>
      </div>
      <div>
        <div className="field-label">{t("描述")}</div>
        <textarea className="textarea" value={description} onChange={(event) => setDescription(event.target.value)} placeholder={t("它擅长什么、什么时候找它。")} />
      </div>
      <div className="row-2">
        <div>
          <div className="field-label" id="agent-runtime-label">{t("运行时")}</div>
          <ChoiceSelect
            aria-labelledby="agent-runtime-label"
            value={runtime}
            options={runtimeOptions}
            onChange={changeRuntime}
          />
        </div>
        <div>
          <div className="field-label" id="agent-model-label">{t("模型")}</div>
          {modelOptions.length > 0 ? (
            <ChoiceSelect
              aria-labelledby="agent-model-label"
              value={model}
              options={modelOptions}
              onChange={setModel}
            />
          ) : (
            <input
              aria-labelledby="agent-model-label"
              className="text-input"
              value={model}
              onChange={(event) => setModel(event.target.value)}
            />
          )}
        </div>
      </div>
      <div>
        <div className="field-label" id="agent-effort-label">{t("思考强度")}</div>
        <ChoiceSelect
          aria-labelledby="agent-effort-label"
          value={effort}
          options={(["low", "medium", "high"] as const).map((value) => ({ value, label: t(effortLabel[value]) }))}
          onChange={setEffort}
        />
      </div>
      {runtime === "codex" ? (
        <div>
          <div className="field-label" id="agent-reviewer-label">{t("默认审批方式")}</div>
          <ChoiceSelect
            aria-labelledby="agent-reviewer-label"
            value={approvalReviewer}
            options={(["user", "auto_review"] as const).map((value) => ({
              value,
              label: t(approvalReviewerLabel[value]),
            }))}
            onChange={setApprovalReviewer}
          />
          <p className="settings-row-meta">{t("新建会话时沿用；单个会话可以在对话里改。")}</p>
        </div>
      ) : null}
      <div>
        <div className="field-label">{t("系统提示词（可选）")}</div>
        <textarea className="textarea" value={systemPrompt} onChange={(event) => setSystemPrompt(event.target.value)} placeholder={t("你是一个…")} />
      </div>
    </Modal>
  );
}
