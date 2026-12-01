import { t } from "../lib/i18n";
import { useState } from "react";
import type { Agent, CreateAgentParams, Effort, RuntimeKind } from "../protocol";
import { useApp } from "../state";
import { effortLabel, runtimeLabel } from "../lib/format";
import { ChoiceSelect } from "./ChoiceControls";
import { EditAgentSkillsModal } from "./EditAgentSkillsModal";
import { EditBotModal } from "./EditBotModal";
import { Avatar, EmptyState, Modal } from "./ui";
import { SettingsDisclosure, SettingsPage } from "./SettingsPage";

export function AgentsView() {
  const { bootstrap, rpc, refresh, toast } = useApp();
  const agents = bootstrap?.agents ?? [];
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [editingAgentId, setEditingAgentId] = useState<string | null>(null);
  const [editingSkillsId, setEditingSkillsId] = useState<string | null>(null);
  const [editingBotId, setEditingBotId] = useState<string | null>(null);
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
          <div className="settings-panel agent-library">
            <ul className="agent-library-list" aria-label={t("Agent 列表")}>
              {agents.map((agent) => (
                <li key={agent.id}>
                  <button
                    className="agent-library-row"
                    type="button"
                    aria-pressed={agent.id === selected.id}
                    aria-controls="agent-detail"
                    onClick={() => setSelectedId(agent.id)}
                  >
                    <span aria-hidden="true"><Avatar name={agent.name} color={agent.color} /></span>
                    <span className="agent-library-name">
                      <strong title={agent.name}>{agent.name}</strong>
                      <span className="settings-row-meta" title={agent.model}>{runtimeLabel[agent.runtime]} · {agent.model}</span>
                    </span>
                  </button>
                </li>
              ))}
            </ul>
            <AgentDetails
              key={selected.id}
              agent={selected}
              edit={() => setEditingAgentId(selected.id)}
              editSkills={() => setEditingSkillsId(selected.id)}
              editBot={() => setEditingBotId(selected.id)}
              remove={() => void deleteAgent(selected)}
            />
          </div>
        ) : (
          <div className="settings-panel"><EmptyState icon="🤖" title={t("还没有 Agent")} /></div>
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
            await refresh();
            setCreating(false);
            setEditingAgentId(null);
            setSelectedId(agent.id);
            toast(editingAgent ? t("Agent 已更新") : t("Agent 已创建"), "success");
          }}
        />
      ) : null}
    </>
  );
}

function AgentDetails({ agent, edit, editSkills, editBot, remove }: {
  agent: Agent;
  edit: () => void;
  editSkills: () => void;
  editBot: () => void;
  remove: () => void;
}) {
  const { bootstrap } = useApp();
  const { bot, permissions, skillIsolation } = agent;
  const memberships = (bootstrap?.memberships ?? []).filter((entry) => entry.agentId === agent.id);
  const botGroupName = bot?.groupId
    ? bootstrap?.groups.find((group) => group.id === bot.groupId)?.name ?? t("当前小组不可用")
    : t("默认小组");

  return (
    <article className="agent-detail" id="agent-detail" aria-labelledby="agent-detail-title">
      <header className="agent-detail-heading">
        <div>
          <h2 id="agent-detail-title">{agent.name}</h2>
          <p className="settings-row-meta">
            {[agent.title, runtimeLabel[agent.runtime], agent.model, t(effortLabel[agent.effort])].filter(Boolean).join(" · ")}
          </p>
        </div>
        <button className="ghost-button" type="button" onClick={edit}>{t("编辑")}</button>
      </header>
      <div className="agent-profile">
        <div className="agent-setting-row">
          <h3>{t("人设")}</h3>
          <div className="settings-detail-text">{agent.description || t("还没有描述。")}</div>
        </div>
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
        <div className="agent-setting-row agent-setting-action">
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
        <div className="agent-setting-row agent-setting-action">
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
        {memberships.length ? (
          <SettingsDisclosure label={t("所在小组")} summary={t("{0} 个小组", memberships.length)}>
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
          </SettingsDisclosure>
        ) : (
          <div className="agent-setting-row agent-setting-action">
            <h3>{t("所在小组")}</h3>
            <span className="settings-row-meta">{t("还没有加入小组。")}</span>
          </div>
        )}
        <footer className="agent-detail-footer">
          <button className="agent-delete-action" type="button" onClick={remove}>{t("删除 Agent")}</button>
        </footer>
      </div>
    </article>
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
      <div>
        <div className="field-label">{t("系统提示词（可选）")}</div>
        <textarea className="textarea" value={systemPrompt} onChange={(event) => setSystemPrompt(event.target.value)} placeholder={t("你是一个…")} />
      </div>
    </Modal>
  );
}
