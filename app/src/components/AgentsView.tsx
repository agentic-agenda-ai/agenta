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

const runtimeSkillsNote = "工作区和内置技能由运行时管理。";

export function AgentsView() {
  const { bootstrap, rpc, refresh, toast } = useApp();
  const agents = bootstrap?.agents ?? [];
  const [selectedId, setSelectedId] = useState<string | null>(agents[0]?.id ?? null);
  const [creating, setCreating] = useState(false);
  const [editingAgentId, setEditingAgentId] = useState<string | null>(null);
  const [editingSkillsId, setEditingSkillsId] = useState<string | null>(null);
  const [editingBotId, setEditingBotId] = useState<string | null>(null);
  const selected = agents.find((agent) => agent.id === selectedId) ?? agents[0];
  const skillIsolation = selected?.skillIsolation ?? false;
  const editingAgent = agents.find((agent) => agent.id === editingAgentId);
  const editingSkills = agents.find((agent) => agent.id === editingSkillsId);
  const editingBot = agents.find((agent) => agent.id === editingBotId);
  const botGroupId = selected?.bot?.groupId;
  const botGroupName = botGroupId
    ? (bootstrap?.groups.find((group) => group.id === botGroupId)?.name ?? t("当前小组不可用"))
    : t("默认小组");

  const memberships = (bootstrap?.memberships ?? []).filter(
    (membership) => membership.agentId === selected?.id,
  );

  return (
    <>
      <SettingsPage title={t("Agent 库")} action={
        <button className="primary-button" onClick={() => setCreating(true)}>
          {t("＋ 新建 Agent")}
        </button>
      }>
        {selected ? (
          <div className="settings-entity-layout">
            <div className="settings-panel settings-entity-list" role="group" aria-label={t("Agent 库")}>
              {agents.map((agent) => (
                <button
                  key={agent.id}
                  className="settings-entity-row"
                  aria-pressed={selected?.id === agent.id}
                  onClick={() => setSelectedId(agent.id)}
                >
                  <Avatar name={agent.name} color={agent.color} />
                  <span className="settings-entity-label">
                    <strong title={agent.name}>{agent.name}</strong>
                    <span className="settings-row-meta">
                      {runtimeLabel[agent.runtime]} · {agent.model}
                    </span>
                  </span>
                </button>
              ))}
            </div>
            <div className="settings-entity-detail">
              <div className="settings-entity-heading">
                <Avatar name={selected.name} color={selected.color} large />
                <div className="settings-entity-name">
                  <h2>{selected.name}</h2>
                  {selected.title ? <div className="settings-row-meta">{selected.title}</div> : null}
                  <div className="settings-row-meta">{runtimeLabel[selected.runtime]} · {selected.model} · {t(effortLabel[selected.effort])}</div>
                </div>
                <div className="settings-actions">
                  <button className="ghost-button" onClick={() => setEditingAgentId(selected.id)}>
                    {t("编辑")}
                  </button>
                  <button
                    className="ghost-button danger"
                    onClick={() => {
                      if (bootstrap?.groups.some((group) => group.leadAgentId === selected.id)) {
                        toast(t("这个 Agent 还是小组组长，先更换组长"), "error");
                        return;
                      }
                      if (
                        !window.confirm(
                          t("删除 Agent「{0}」？已归档会话和对应 worktree 也会被清理。", selected.name),
                        )
                      ) {
                        return;
                      }
                      void rpc("agent.delete", { agentId: selected.id })
                        .then(async () => {
                          setSelectedId(null);
                          await refresh();
                          toast(t("Agent 已删除"), "success");
                        })
                        .catch(() => undefined);
                    }}
                  >
                    {t("删除")}
                  </button>
                </div>
              </div>
              <div className="settings-panel settings-detail-block">
                <h3>{t("人设")}</h3>
                <div style={{ lineHeight: 1.65, whiteSpace: "pre-wrap" }}>
                  {selected.description || t("还没有描述。")}
                </div>
                {selected.systemPrompt ? (
                  <SettingsDisclosure label={<span>{t("系统提示词")}</span>}>
                    <div className="settings-detail-text">{selected.systemPrompt}</div>
                  </SettingsDisclosure>
                ) : null}
              </div>
              <div className="settings-panel settings-detail-block">
                <h3>{t("权限（小组只能收紧，不能放宽）")}</h3>
                <div className="kv">
                  <span className="k">{t("写文件")}</span>
                  <span>{selected.permissions.canWrite ? t("允许") : t("只读")}</span>
                  <span className="k">{t("网络")}</span>
                  <span>{selected.permissions.canNetwork ? t("允许") : t("禁止")}</span>
                  <span className="k">{t("执行命令")}</span>
                  <span>{selected.permissions.canRunCommands ? t("允许") : t("禁止")}</span>
                  <span className="k">{t("机器")}</span>
                  <span>{selected.permissions.allowedMachines.join("、") || t("本机")}</span>
                </div>
              </div>
              <div className="settings-panel settings-detail-block">
                <h3>{t("所在小组")}</h3>
                {memberships.length === 0 ? (
                  <div style={{ color: "var(--muted)" }}>{t("还没有加入小组。")}</div>
                ) : (
                  <table className="table">
                    <thead>
                      <tr>
                        <th>{t("小组")}</th>
                        <th>{t("角色")}</th>
                        <th>{t("职责")}</th>
                        <th>{t("额外技能")}</th>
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
                            <td>{membership.role === "lead" ? t("组长") : t("成员")}</td>
                            <td>{membership.duty || "—"}</td>
                            <td>{membership.extraSkills.join("、") || "—"}</td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                )}
              </div>
              <div className="settings-panel settings-detail-block">
                <div className="settings-section-heading">
                  <h3>{t("飞书 Bot")}</h3>
                  <button className="ghost-button" onClick={() => setEditingBotId(selected.id)}>
                    {selected.bot ? t("编辑绑定") : t("绑定飞书 Bot")}
                  </button>
                </div>
                {selected.bot ? (
                  <div className="kv">
                    <span className="k">{t("飞书 profile")}</span>
                    <span>{selected.bot.larkProfile}</span>
                    <span className="k">{t("路由")}</span>
                    <span>
                      {selected.bot.routeTo === "self_"
                        ? t("自己处理")
                        : selected.bot.routeTo === "group"
                          ? t("交给 {0}", botGroupName)
                          : t("交给 Router")}
                    </span>
                    <span className="k">{t("仅响应")}</span>
                    <span>{selected.bot.ownerOpenId || t("未配置（消息会被忽略）")}</span>
                  </div>
                ) : (
                  <div style={{ color: "var(--muted)", lineHeight: 1.65 }}>
                    {t("绑定 Bot 后，Agent 可以接收飞书消息。")}
                  </div>
                )}
              </div>
              <div className="settings-panel settings-detail-block">
                <div className="skill-heading">
                  <h3>{t("技能隔离")}</h3>
                  <span className={`chip ${skillIsolation ? "purple" : "dim"}`}>
                    {skillIsolation ? t("已开启") : t("已关闭 · 跟随运行时默认技能")}
                  </span>
                  <button className="ghost-button" onClick={() => setEditingSkillsId(selected.id)}>
                    {t("编辑技能")}
                  </button>
                </div>
                <div className="skill-note">{t(runtimeSkillsNote)}</div>
                {selected.skills.length > 0 ? (
                  <div className="skill-summary">
                    {!skillIsolation ? <span className="skill-note">{t("已保留的选择")}</span> : null}
                    {selected.skills.map((skill) => <span className="chip purple" key={skill}>{skill}</span>)}
                  </div>
                ) : skillIsolation ? (
                  <div className="skill-note skill-summary">{t("未选择个人技能")}</div>
                ) : null}
              </div>
            </div>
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
            setCreating(false);
            setEditingAgentId(null);
            setSelectedId(agent.id);
            await refresh();
            toast(editingAgent ? t("Agent 已更新") : t("Agent 已创建"), "success");
          }}
        />
      ) : null}
    </>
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
