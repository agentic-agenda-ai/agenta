import { t } from "../lib/i18n";
import { useEffect, useRef, useState } from "react";
import type { Agent, BotBinding, BotRoute, CreateAgentParams, Effort, RuntimeKind } from "../protocol";
import { useApp } from "../state";
import { effortLabel, runtimeLabel } from "../lib/format";
import { ChoiceSelect, ToggleSwitch } from "./ChoiceControls";
import { SkillPicker } from "./SkillPicker";
import { Avatar, EmptyState, Modal } from "./ui";

const runtimeSkillsNote = "工作区和内置技能由运行时管理。";

export function AgentsView() {
  const { bootstrap, rpc, refresh, toast } = useApp();
  const agents = bootstrap?.agents ?? [];
  const [selectedId, setSelectedId] = useState<string | null>(agents[0]?.id ?? null);
  const [creating, setCreating] = useState(false);
  const [agentEdit, setAgentEdit] = useState<{ id: string; focusSkills?: boolean } | null>(null);
  const [editingBotId, setEditingBotId] = useState<string | null>(null);
  const selected = agents.find((agent) => agent.id === selectedId) ?? agents[0];
  const skillIsolation = selected?.skillIsolation ?? false;
  const editingAgent = agents.find((agent) => agent.id === agentEdit?.id);
  const editingBot = agents.find((agent) => agent.id === editingBotId);
  const botGroupId = selected?.bot?.groupId;
  const botGroupName = botGroupId
    ? (bootstrap?.groups.find((group) => group.id === botGroupId)?.name ?? t("当前小组不可用"))
    : t("默认小组");

  const memberships = (bootstrap?.memberships ?? []).filter(
    (membership) => membership.agentId === selected?.id,
  );

  return (
    <div className="page">
      <div className="page-header">
        <div>
          <h1>Agent</h1>
          <p>{t("Agent = 运行时 + 模型 + 人设 + 技能 + 权限。小组和 Bot 都只是引用它。")}</p>
        </div>
        <div className="spacer" />
        <button className="primary-button" onClick={() => setCreating(true)}>
          {t("＋ 新建 Agent")}
        </button>
      </div>
      <div className="agent-layout">
        <div className="agent-side">
          <div className="section">{t("全部 Agent ·") + " "} {agents.length}</div>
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
            <EmptyState icon="🤖" title={t("还没有 Agent")}>
              {t("完成 onboarding 后会自动创建一个默认 Agent。")}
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
                <span className="chip dim">{t(effortLabel[selected.effort])}</span>
                <button className="ghost-button" onClick={() => setAgentEdit({ id: selected.id })}>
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
              <div className="card">
                <h3>{t("人设")}</h3>
                <div style={{ lineHeight: 1.65, whiteSpace: "pre-wrap" }}>
                  {selected.description || t("还没有描述。")}
                </div>
                {selected.systemPrompt ? (
                  <div style={{ marginTop: 10, color: "var(--text-subtle)", whiteSpace: "pre-wrap", lineHeight: 1.6 }}>
                    {selected.systemPrompt}
                  </div>
                ) : null}
              </div>
              <div className="card">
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
              <div className="card">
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
              <div className="card">
                <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                  <h3 style={{ margin: 0 }}>Bot</h3>
                  <div className="spacer" />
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
                    {t("没有绑定 Bot。绑定后，这个 Agent 会用对应的 lark-cli profile 长连接接收飞书消息，并按路由策略处理。")}
                  </div>
                )}
              </div>
              <div className="card">
                <div className="skill-heading">
                  <h3>{t("技能隔离")}</h3>
                  <span className={`chip ${skillIsolation ? "purple" : "dim"}`}>
                    {skillIsolation ? t("已开启") : t("已关闭 · 跟随运行时默认技能")}
                  </span>
                  <div className="spacer" />
                  <button className="ghost-button" onClick={() => setAgentEdit({ id: selected.id, focusSkills: true })}>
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
            </>
          )}
        </div>
      </div>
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
          focusSkills={agentEdit?.focusSkills}
          onClose={() => {
            setCreating(false);
            setAgentEdit(null);
          }}
          onSaved={async (agent) => {
            setCreating(false);
            setAgentEdit(null);
            setSelectedId(agent.id);
            await refresh();
            toast(editingAgent ? t("Agent 已更新") : t("Agent 已创建"), "success");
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
  const groups = bootstrap?.groups ?? [];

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
      title={t("绑定飞书 Bot · {0}", agent.name)}
      onClose={onClose}
      footer={
        <>
          {agent.bot ? (
            <button className="ghost-button danger" disabled={saving} onClick={() => void unbind()}>
              {t("解除绑定")}
            </button>
          ) : null}
          <div className="spacer" />
          <button className="ghost-button" onClick={onClose}>
            {t("取消")}
          </button>
          <button className="primary-button" disabled={saving || !profile.trim()} onClick={() => void save()}>
            {saving ? t("保存中…") : t("保存")}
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
            {t("用 `lark-cli profile list` 查看已有 profile。每个 Bot 会单独起一个长连接。")}
          </div>
        </div>
        <div>
          <label className="field-label" htmlFor="bot-owner-open-id">owner open_id</label>
          <input
            id="bot-owner-open-id"
            className="text-input"
            value={ownerOpenId}
            onChange={(event) => setOwnerOpenId(event.target.value)}
            placeholder={t("ou_xxxxxxxxxxxxxxxx（留空自动用 whoami 获取）")}
          />
          <div className="step-sub" style={{ marginTop: 6 }}>
            {t("只有这个飞书用户的消息会创建 Todo 或进入收件箱；留空时保存会自动调用 `lark-cli whoami`。")}
          </div>
        </div>
        <div>
          <div className="field-label" id="bot-route-label">{t("消息路由")}</div>
          <ChoiceSelect
            aria-labelledby="bot-route-label"
            value={route}
            options={[
              { value: "router", label: t("交给 Router（先进收件箱）") },
              { value: "self_", label: t("自己直接处理（建 Todo 并分配给自己）") },
              { value: "group", label: t("交给指定小组") },
            ]}
            onChange={setRoute}
          />
        </div>
        {route === "group" ? (
          <div>
            <div className="field-label" id="bot-group-label">{t("目标小组")}</div>
            <ChoiceSelect
              aria-labelledby="bot-group-label"
              value={groupId}
              options={[
                { value: "", label: t("默认小组") },
                ...(groupId && !groups.some((group) => group.id === groupId)
                  ? [{ value: groupId, label: t("当前小组不可用"), disabled: true }]
                  : []),
                ...groups.map((group) => ({
                  value: group.id,
                  label: `${group.emoji} ${group.name}`,
                })),
              ]}
              onChange={setGroupId}
            />
          </div>
        ) : null}
        <div className="step-sub">
          {t("飞书消息默认进收件箱；选“自己”或“小组”后会直接创建 Todo。GitHub 上带 `agenta` label 的 issue 会直接交给 Router Agent。")}
        </div>
      </div>
    </Modal>
  );
}

function AgentFormModal({
  agent,
  focusSkills,
  onClose,
  onSaved,
}: {
  agent?: Agent;
  focusSkills?: boolean;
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
  const [skillIsolation, setSkillIsolation] = useState(agent?.skillIsolation ?? false);
  const [skills, setSkills] = useState(agent?.skills ?? []);
  const [systemPrompt, setSystemPrompt] = useState(agent?.systemPrompt ?? "");
  const [saving, setSaving] = useState(false);

  const skillsSection = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (focusSkills) skillsSection.current?.scrollIntoView({ block: "nearest" });
  }, [focusSkills]);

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
      const payload: CreateAgentParams = {
        name: name.trim(),
        title: title.trim() || "Agent",
        description: description.trim(),
        runtime,
        model: model.trim(),
        effort,
        systemPrompt: systemPrompt.trim(),
        skills,
        skillIsolation,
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
      <div className="skill-settings" ref={skillsSection}>
        <label className="skill-row">
          <span className="skill-row-text">
            <span id="agent-skill-isolation-label">{t("技能隔离")}</span>
            <span className="skill-note">
              {skillIsolation
                ? t("启用所选技能，并叠加小组和成员授权。")
                : t("跟随运行时默认技能，保留已选项。")}
              {t(" 保存后用于新建或重新加载的会话。")}
            </span>
          </span>
          <ToggleSwitch
            aria-labelledby="agent-skill-isolation-label"
            checked={skillIsolation}
            onChange={setSkillIsolation}
          />
        </label>
        {skillIsolation ? (
          <SkillPicker
            key={runtime}
            runtime={runtime}
            value={skills}
            onChange={setSkills}
            labelledBy="agent-skill-isolation-label"
          />
        ) : null}
      </div>
    </Modal>
  );
}
