import { useCallback, useEffect, useRef, useState, type MouseEvent } from "react";
import { copyTextWithFeedback } from "../lib/clipboard";
import { t } from "../lib/i18n";
import { activeGroups, groupOptionLabel } from "../lib/entityLifecycle";
import type { Agent, BotBinding, BotRoute, LarkGroupTrigger, LarkProjectOption, LarkProfile, LarkProfiles, LarkSetup } from "../protocol";
import { useApp } from "../state";
import { GroupBadge, UnsetIcon } from "./choiceIcons";
import { ChoiceSelect } from "./ChoiceControls";
import { MultiChoicePicker } from "./MultiChoicePicker";
import { todoCommandActionLabel } from "./TodoCommandsSettings";
import { Modal } from "./ui";

const authorizationHosts = new Set([
  "accounts.feishu.cn", "open.feishu.cn", "applink.feishu.cn",
  "accounts.larksuite.com", "open.larksuite.com", "applink.larksuite.com",
]);

function externalUrl(url: string | null | undefined) {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    if (parsed.protocol === "https:" && !parsed.username && !parsed.password &&
        !parsed.port && authorizationHosts.has(parsed.hostname)) return url;
  } catch {
    // A setup link is optional until the CLI returns one.
  }
  return null;
}

function botDisplayName(name: string) {
  return /^agenta-[a-f0-9]{32}$/.test(name) ? `Agenta Bot · ${name.slice(7, 15)}` : name;
}

function projectKey(project: { spaceId?: string | null; projectId: string }) {
  return JSON.stringify([project.spaceId ?? null, project.projectId]);
}

export function EditBotModal({
  agent,
  onClose,
  onSaved,
}: {
  agent: Agent;
  onClose: () => void;
  onSaved: () => Promise<void>;
}) {
  const { bootstrap, connection, onEvent, rpc, toast } = useApp();
  const groups = bootstrap?.groups ?? [];
  const activeGroupList = activeGroups(groups);
  const [profile, setProfile] = useState(agent.bot?.larkProfile ?? "");
  const [recipient, setRecipient] = useState(agent.bot?.ownerOpenId ?? "");
  const [route, setRoute] = useState<BotRoute>(agent.bot?.routeTo ?? "router");
  const [groupId, setGroupId] = useState(agent.bot?.groupId ?? "");
  const selectedGroup = groups.find((group) => group.id === groupId);
  const [disabledByProfile, setDisabledByProfile] = useState(() => new Map<string, string[]>());
  const [groupTriggers, setGroupTriggers] = useState(() => new Map<string, LarkGroupTrigger>(
    agent.bot?.groupTrigger ? [[agent.bot.larkProfile, agent.bot.groupTrigger]] : [],
  ));
  const [projects, setProjects] = useState<LarkProjectOption[]>([]);
  const [projectsFailed, setProjectsFailed] = useState(false);
  const [list, setList] = useState<LarkProfiles>();
  const [loading, setLoading] = useState(true);
  const [listFailed, setListFailed] = useState(false);
  const [setup, setSetup] = useState<LarkSetup>();
  const [starting, setStarting] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [setupError, setSetupError] = useState<"start" | "status" | "cancel">();
  const [openedFailed, setOpenedFailed] = useState(false);
  const [saving, setSaving] = useState(false);

  const listRequest = useRef(0);
  const active = useRef<{ id?: string; creating: boolean } | null>(null);
  const lastAutoUrl = useRef<string | null>(null);

  const profileName = profile.trim();
  const groupTrigger = groupTriggers.get(profileName) ?? {
    chatId: "", botOpenId: "", allowOwnerMention: false, autoReplyResult: false,
  };
  const chatId = groupTrigger.chatId.trim();
  const botOpenId = groupTrigger.botOpenId.trim();
  const hasGroupTrigger = !!(chatId || botOpenId);
  const project = groupTrigger.project;
  const selectedProjectKey = project ? projectKey(project) : "";
  const selectedProject = projects.find((option) => projectKey(option) === selectedProjectKey);
  const selectedProjectAgents = selectedProject?.agents ?? [];
  const currentProjectAgent = project?.agentId
    ? selectedProjectAgents.find((candidate) => candidate.id === project.agentId) : undefined;
  const currentProjectAgentGlobal = project?.agentId
    ? bootstrap?.agents.find((candidate) => candidate.id === project.agentId) : undefined;
  const currentProjectAgentArchived = Boolean(currentProjectAgentGlobal?.archived);
  const activeProjectAgents = selectedProjectAgents.filter((candidate) => {
    const globalAgent = bootstrap?.agents.find((agent) => agent.id === candidate.id);
    return !globalAgent || !globalAgent.archived;
  });
  const topicId = project?.topicId?.trim() || null;
  const dispatchExample = `/do ${t("检查构建结果")}${project ? "" : `\n工作区：${t("名称")}`}`;
  const commands = bootstrap?.settings.inputCommands ?? [];
  const boundDisabledIds = agent.bot?.larkProfile === profileName ? agent.bot.disabledCommandIds ?? [] : [];
  const disabledCommandIds = disabledByProfile.get(profileName) ?? boundDisabledIds;
  const selected = list?.profiles.find((item) => item.name === profileName);
  const boundElsewhere = (item: LarkProfile) =>
    item.boundAgentId !== null && item.boundAgentId !== agent.id;
  const setupUrl = externalUrl(setup?.url);
  const setupBusy = starting || cancelling || setup?.status === "starting" || setup?.status === "waiting";
  const setupId = setupBusy ? setup?.id : undefined;
  const configuringBot = setup?.phase === "configuringBot";
  const canSave = !saving && !setupBusy && !loading && !!profileName &&
    (!hasGroupTrigger || (/^oc_[a-zA-Z0-9]+$/.test(chatId) && /^ou_[a-zA-Z0-9]+$/.test(botOpenId))) &&
    (!topicId || /^(omt|om)_[a-zA-Z0-9]+$/.test(topicId)) &&
    !(selected && boundElsewhere(selected)) && (!selected || selected.authorized || !!recipient.trim());

  function changeGroupTrigger(change: Partial<LarkGroupTrigger>) {
    setGroupTriggers((current) => new Map(current).set(profileName, { ...groupTrigger, ...change }));
  }

  function changeProfile(value: string) {
    if (value.trim() !== profileName) {
      setRecipient("");
      setSetup(undefined);
      setSetupError(undefined);
    }
    setProfile(value);
  }

  const refreshList = useCallback(async () => {
    const request = ++listRequest.current;
    setLoading(true);
    setListFailed(false);
    try {
      const result = await rpc<LarkProfiles>("lark.listBots", {});
      if (request === listRequest.current) setList(result);
    } catch {
      if (request === listRequest.current) setListFailed(true);
    } finally {
      if (request === listRequest.current) setLoading(false);
    }
  }, [rpc]);

  useEffect(() => {
    if (!hasGroupTrigger || connection !== "online") return;
    let active = true;
    setProjects([]);
    setProjectsFailed(false);
    void rpc<LarkProjectOption[]>("lark.projectOptions", {
      agentId: agent.id,
      routeTo: route,
      groupId: route === "group" ? groupId || null : null,
    }).then((options) => {
      if (active) setProjects(options);
    }).catch(() => {
      if (active) setProjectsFailed(true);
    });
    return () => { active = false; };
  }, [agent.id, connection, groupId, hasGroupTrigger, route, rpc]);

  const cancelOnClose = useCallback(() => {
    const run = active.current;
    active.current = null;
    ++listRequest.current;
    if (run?.id) void rpc("lark.cancelSetup", { id: run.id }).catch(() => {});
  }, [rpc]);

  useEffect(() => {
    void refreshList();
    return cancelOnClose;
  }, [refreshList, cancelOnClose]);

  const receiveSetup = useCallback((result: LarkSetup) => {
    setSetup(result);
    if (result.status === "complete" || result.status === "failed") {
      const creating = active.current?.creating;
      active.current = null;
      if (result.phase === "authorizingAccount") {
        setProfile(result.profile);
        if (creating || result.status === "complete") setRecipient("");
        void refreshList();
      }
      if (lastAutoUrl.current) window.agenta?.focusMain();
    }
  }, [refreshList]);

  async function startSetup(name: string | null) {
    if (active.current) return;
    const run: { id?: string; creating: boolean } = { creating: name === null };
    active.current = run;
    lastAutoUrl.current = null;
    setStarting(true);
    setSetup(undefined);
    setSetupError(undefined);
    setOpenedFailed(false);
    try {
      const result = await rpc<LarkSetup>("lark.startSetup", { profile: name });
      if (active.current !== run) {
        if (result.status === "starting" || result.status === "waiting") {
          void rpc("lark.cancelSetup", { id: result.id }).catch(() => {});
        }
        return;
      }
      run.id = result.id;
      receiveSetup(result);
    } catch {
      if (active.current !== run) return;
      active.current = null;
      setSetupError("start");
    } finally {
      setStarting(false);
    }
  }

  useEffect(() => {
    const run = active.current;
    if (!run || !setupId || cancelling || connection !== "online") return;
    let stopped = false;
    let latestRequest = 0;
    async function readProgress() {
      const request = ++latestRequest;
      try {
        const result = await rpc<LarkSetup>("lark.setupStatus", { id: setupId });
        if (stopped || active.current !== run || request !== latestRequest) return;
        setSetupError((error) => error === "status" ? undefined : error);
        receiveSetup(result);
      } catch {
        if (stopped || active.current !== run || request !== latestRequest) return;
        setSetupError("status");
      }
    }
    const unsubscribe = onEvent((event) => {
      if (event.type === "larkSetupChanged" && event.id === setupId) void readProgress();
    });
    // Read the current snapshot in case a change arrived before subscribing.
    void readProgress();
    return () => {
      stopped = true;
      unsubscribe();
    };
  }, [cancelling, connection, onEvent, receiveSetup, rpc, setupId]);

  useEffect(() => {
    if (!setupUrl || !setupBusy || lastAutoUrl.current === setupUrl || !window.agenta?.openExternal) return;
    lastAutoUrl.current = setupUrl;
    setOpenedFailed(false);
    let stopped = false;
    void window.agenta.openExternal(setupUrl).catch(() => {
      if (!stopped) setOpenedFailed(true);
    });
    return () => { stopped = true; };
  }, [setupBusy, setupUrl]);

  async function cancelSetup() {
    const run = active.current;
    if (!run?.id) return;
    setCancelling(true);
    try {
      await rpc("lark.cancelSetup", { id: run.id });
      if (active.current !== run) return;
      active.current = null;
      if (setup?.phase === "authorizingAccount") {
        setProfile(setup.profile);
        if (run.creating) setRecipient("");
      }
      setSetup(undefined);
      setSetupError(undefined);
      void refreshList();
    } catch {
      if (active.current === run) setSetupError("cancel");
    } finally {
      setCancelling(false);
    }
  }

  function close() {
    cancelOnClose();
    onClose();
  }

  function openSetupLink(event: MouseEvent<HTMLAnchorElement>) {
    if (!setupUrl || openedFailed || !window.agenta?.openExternal) return;
    event.preventDefault();
    void window.agenta.openExternal(setupUrl).catch(() => setOpenedFailed(true));
  }

  async function updateBot(bot: BotBinding | null) {
    setSaving(true);
    try {
      await rpc("agent.updateBot", { agentId: agent.id, bot });
      await onSaved();
    } catch {
      // The RPC surfaces the error.
    } finally {
      setSaving(false);
    }
  }

  function save() {
    if (!canSave) return;
    void updateBot({
      larkProfile: profileName,
      routeTo: route,
      groupId: route === "group" ? groupId || null : null,
      // For an authorized profile, updateBot resolves the logged-in user's Open ID.
      ownerOpenId: recipient.trim() || null,
      disabledCommandIds,
      groupTrigger: hasGroupTrigger ? {
        ...groupTrigger, chatId, botOpenId, project: project ? { ...project, topicId } : null,
      } : null,
    });
  }

  const profileOptions = [
    { value: "", label: t("选择本机飞书 Bot") },
    ...(!selected && profileName ? [{ value: profileName, label: t("{0} · 手动 Profile", profileName) }] : []),
    ...(list?.profiles.map((item) => {
      const account = item.authorized ? item.user || t("已授权") : t("未授权");
      const binding = boundElsewhere(item)
        ? t("已绑定其他 Agent（{0}）", item.boundAgentName || item.boundAgentId || "")
        : null;
      return {
        value: item.name,
        label: [botDisplayName(item.name), account, binding].filter(Boolean).join(" · "),
        disabled: boundElsewhere(item),
      };
    }) ?? []),
  ];

  return (
    <Modal
      title={t("绑定飞书 Bot · {0}", agent.name)}
      onClose={close}
      footer={
        <>
          {agent.bot ? (
            <button className="ghost-button danger" disabled={saving || setupBusy} onClick={() => void updateBot(null)}>
              {t("解除绑定")}
            </button>
          ) : null}
          <div className="spacer" />
          <button className="ghost-button" onClick={close}>{t("取消")}</button>
          <button className="primary-button" disabled={!canSave} onClick={save}>
            {saving ? t("保存中…") : t("保存")}
          </button>
        </>
      }
    >
      <div>
        <label className="field-label" htmlFor="bot-profile">{t("飞书 Bot")}</label>
        <ChoiceSelect
          id="bot-profile"
          value={profileName}
          options={profileOptions}
          onChange={changeProfile}
          disabled={setupBusy || saving || loading}
        />
      </div>
      <div className="bot-actions">
        <button className="ghost-button" disabled={loading || saving} onClick={() => void refreshList()}>
          {loading ? t("正在刷新…") : t("刷新列表")}
        </button>
        <button
          className="ghost-button"
          disabled={!list?.available || loading || setupBusy || saving}
          onClick={() => void startSetup(null)}
        >
          {t("添加并授权飞书 Bot")}
        </button>
        {selected && !selected.authorized && !boundElsewhere(selected) ? (
          <button
            className="ghost-button"
            disabled={!list?.available || loading || setupBusy || saving}
            onClick={() => void startSetup(selected.name)}
          >
            {t("授权接收账号")}
          </button>
        ) : null}
      </div>
      {listFailed ? <div className="step-sub" role="status">{t("无法读取飞书 Bot 列表，请重试。")}</div> : null}
      {list?.error ? <div className="step-sub" role="status">{t(list.error)}</div> : null}
      {list?.available === false ? (
        <div className="step-sub">
          {t("本机未检测到飞书 CLI。安装后请刷新列表。")}
          <div className="bot-actions">
            <a href="https://open.feishu.cn/" target="_blank" rel="noreferrer">{t("飞书开放平台")}</a>
            <a href="https://github.com/larksuite/cli#install" target="_blank" rel="noreferrer">
              {t("CLI 安装文档")}
            </a>
          </div>
        </div>
      ) : null}
      {list?.available && !list.error && list.profiles.length === 0 && !loading ? (
        <div className="step-sub">{t("本机暂无飞书 Bot。")}</div>
      ) : null}
      {starting || setup || setupError ? (
        <div className="bot-setup">
          <div className="step-sub" role="status">
            {starting && !setup ? t("正在启动飞书配置…") : null}
            {setup?.status === "starting" ? t(configuringBot
              ? "正在准备 Bot 开通链接…"
              : "正在准备接收账号授权链接…") : null}
            {setup?.status === "waiting" ? t(configuringBot
              ? "请在浏览器选择或开通 Bot，完成后将自动打开账号授权。"
              : "请在浏览器确认账号授权，完成后将自动回到 Agenta。") : null}
            {setup?.status === "complete" ? t("账号已授权，可以保存绑定。") : null}
            {setup?.status === "failed" ? t(setup.error || "飞书配置失败，请重试。") : null}
            {setupError === "start" ? t("无法启动飞书配置，请重试。") : null}
            {setupError === "status" ? t("无法获取飞书配置状态，可以取消后重试。") : null}
            {setupError === "cancel" ? t("取消失败，请重试。") : null}
          </div>
          {setupBusy && (setupUrl || setup?.id) ? (
            <div className="bot-actions">
              {setupUrl ? (
                <a href={setupUrl} target="_blank" rel="noreferrer" onClick={openSetupLink}>
                  {t("打开飞书授权链接")}
                </a>
              ) : null}
              {setup?.id ? (
                <button className="ghost-button" disabled={cancelling} onClick={() => void cancelSetup()}>
                  {t("取消授权流程")}
                </button>
              ) : null}
            </div>
          ) : null}
          {setupBusy && setup?.qrCode?.startsWith("data:image/png;base64,") ? (
            <img className="bot-setup-qr" src={setup.qrCode} alt={t("飞书授权二维码")} width={144} height={144} />
          ) : null}
          {setupBusy && openedFailed ? (
            <div className="step-sub" role="status">{t("无法自动打开浏览器，可点击链接或扫描二维码。")}</div>
          ) : null}
        </div>
      ) : null}
      <div>
        <label className="field-label" htmlFor="bot-route">{t("消息路由")}</label>
        <ChoiceSelect
          id="bot-route"
          value={route}
          options={[
            { value: "router", label: t("按意图分拣") },
            { value: "self_", label: t("自己直接处理（建 Todo 并分配给自己）") },
            { value: "group", label: t("交给指定小组") },
          ]}
          onChange={setRoute}
        />
        <p className="step-sub">
          {t("使用「创建并开始」指令时，可另起一行指定「工作区：名称」。")}
        </p>
        {route === "router" ? <p className="step-sub">{t("其他消息进入收件箱。")}</p> : null}
      </div>
      {route === "group" ? (
        <div>
          <label className="field-label" htmlFor="bot-group">{t("目标小组")}</label>
          <ChoiceSelect
            id="bot-group"
            value={groupId}
            options={[
              { value: "", label: t("默认小组"), icon: <UnsetIcon /> },
              ...(groupId && (!selectedGroup || selectedGroup.archived)
                ? [{
                    value: groupId,
                    label: selectedGroup ? groupOptionLabel(selectedGroup) : t("当前小组不可用"),
                    disabled: true,
                  }]
                : []),
              ...activeGroupList.map((group) => ({
                value: group.id,
                label: group.name,
                icon: <GroupBadge emoji={group.emoji} />,
              })),
            ]}
            onChange={setGroupId}
          />
        </div>
      ) : null}
      {commands.length > 0 || disabledCommandIds.length > 0 ? (
        <section aria-labelledby="bot-todo-commands-title">
          <h3 className="field-label" id="bot-todo-commands-title">{t("已停用的 Todo 指令")}</h3>
          <p className="step-sub">{t("继承全局设置，关闭指令只影响当前 Bot。")}</p>
          <MultiChoicePicker
            key={profileName}
            variant="tags"
            labelId="bot-todo-commands-title"
            addLabel={t("停用指令")}
            searchLabel={t("搜索指令")}
            emptyLabel={t("全部沿用全局设置")}
            values={disabledCommandIds}
            options={commands.map((command) => ({
              value: command.id,
              label: command.trigger,
              description: [todoCommandActionLabel(command.action), ...command.aliases].join(" · "),
            }))}
            onChange={(ids) => setDisabledByProfile((current) => new Map(current).set(profileName, ids))}
            disabled={!profileName || setupBusy || saving}
          />
        </section>
      ) : null}
      <details className="bot-advanced">
        <summary>{t("高级配置")}</summary>
        <div>
          <label className="field-label" htmlFor="bot-manual-profile">{t("手动 Profile")}</label>
          <input
            id="bot-manual-profile"
            className="text-input"
            value={profile}
            disabled={setupBusy || saving}
            onChange={(event) => changeProfile(event.currentTarget.value)}
          />
        </div>
        <div>
          <label className="field-label" htmlFor="bot-recipient">{t("接收人 ID")}</label>
          <input
            id="bot-recipient"
            className="text-input"
            value={recipient}
            placeholder="ou_xxxxxxxxxxxxxxxx"
            disabled={setupBusy || saving}
            onChange={(event) => setRecipient(event.currentTarget.value)}
          />
          <div className="step-sub">{t("留空时使用所选 Bot 已登录的飞书账号。")}</div>
        </div>
        <div>
          <label className="field-label" htmlFor="bot-chat-id">{t("触发群 ID")}</label>
          <input
            id="bot-chat-id"
            className="text-input"
            value={groupTrigger.chatId}
            placeholder="oc_xxxxxxxxxxxxxxxx"
            disabled={!profileName || setupBusy || saving}
            onChange={(event) => changeGroupTrigger({ chatId: event.currentTarget.value })}
          />
        </div>
        <div>
          <label className="field-label" htmlFor="bot-open-id">{t("Bot Open ID")}</label>
          <input
            id="bot-open-id"
            className="text-input"
            value={groupTrigger.botOpenId}
            placeholder="ou_xxxxxxxxxxxxxxxx"
            disabled={!profileName || setupBusy || saving}
            onChange={(event) => changeGroupTrigger({ botOpenId: event.currentTarget.value })}
          />
          <div className="step-sub">{t("填写同一个 Bot 的 Open ID 和唯一的触发群 ID。两项留空时关闭群触发。")}</div>
        </div>
        {hasGroupTrigger ? (
          <>
            <div>
              <label className="field-label" htmlFor="bot-project">{t("群消息目标项目")}</label>
              <ChoiceSelect
                id="bot-project"
                value={selectedProjectKey}
                options={[
                  { value: "", label: t("沿用消息路由") },
                  ...(project && !selectedProject
                    ? [{ value: selectedProjectKey, label: t("当前绑定项目不可用"), disabled: true }]
                    : []),
                  ...projects.map((option) => ({
                    value: projectKey(option),
                    label: option.spaceId ? option.name : `${t("个人空间")} / ${option.name}`,
                  })),
                ]}
                onChange={(value) => {
                  const option = projects.find((item) => projectKey(item) === value);
                  changeGroupTrigger({ project: option ? { projectId: option.projectId, spaceId: option.spaceId } : null });
                }}
                disabled={!chatId || !botOpenId || setupBusy || saving}
              />
              {projectsFailed && <p className="step-sub" role="status">{t("无法读取可绑定项目。")}</p>}
            </div>
            {project ? (
              <>
                <div>
                  <label className="field-label" htmlFor="bot-project-topic">{t("飞书话题限定（选填）")}</label>
                  <input id="bot-project-topic" className="text-input"
                    value={project.topicId ?? ""}
                    placeholder="omt_… / om_…"
                    disabled={setupBusy || saving}
                    onChange={(event) => changeGroupTrigger({ project: { ...project, topicId: event.currentTarget.value } })}
                  />
                </div>
                <div>
                  <label className="field-label" htmlFor="bot-project-agent">{t("/do 执行 Agent")}</label>
                  <ChoiceSelect
                    id="bot-project-agent"
                    value={project.agentId ?? ""}
                    options={[
                      { value: "", label: t(project.spaceId ? "保存为待安排" : "使用绑定或项目默认 Agent") },
                      ...(project.agentId && (!currentProjectAgent || currentProjectAgentArchived)
                        ? [{
                            value: project.agentId,
                            label: currentProjectAgent
                              ? t("{0}（已归档）", currentProjectAgent.name)
                              : t("当前 Agent 不可用"),
                            disabled: true,
                          }]
                        : []),
                      ...activeProjectAgents.map(({ id, name }) => ({ value: id, label: name })),
                    ]}
                    onChange={(value) => changeGroupTrigger({ project: { ...project, agentId: value || null } })}
                    disabled={setupBusy || saving}
                  />
                </div>
              </>
            ) : null}
          </>
        ) : null}
        <div>
          <h3 className="field-label">{t("群派工示例（默认指令）")}</h3>
          <div className="bot-dispatch-example">
            <pre><code>{dispatchExample}</code></pre>
            <button type="button" className="ghost-button" onClick={() => void copyTextWithFeedback(dispatchExample, toast)}>
              {t("复制示例")}
            </button>
          </div>
          <p className="step-sub">
            {t(project
              ? "在绑定的群或话题先 @ Bot，再使用 /todo 记录任务或 /do 请求开工。"
              : "在触发群先 @ Bot，再粘贴示例。将「名称」换成实际工作区名称，或省略第二行。")}
          </p>
        </div>
        <label>
          <input
            type="checkbox"
            checked={hasGroupTrigger && (groupTrigger.allowOwnerMention ?? false)}
            disabled={!profileName || !chatId || !botOpenId || setupBusy || saving}
            onChange={(event) => changeGroupTrigger({ allowOwnerMention: event.currentTarget.checked })}
          />
          {t("允许接收人在触发群 @ 自己")}
        </label>
        <label>
          <input
            type="checkbox"
            checked={hasGroupTrigger && !project?.spaceId && (groupTrigger.autoReplyResult ?? false)}
            disabled={!profileName || !chatId || !botOpenId || !!project?.spaceId || setupBusy || saving}
            aria-describedby="bot-auto-reply-result-help"
            onChange={(event) => changeGroupTrigger({ autoReplyResult: event.currentTarget.checked })}
          />
          {t("完成后自动回结果")}
        </label>
        <div id="bot-auto-reply-result-help" className="step-sub">
          {t(project?.spaceId
            ? "协作项目的执行结果在原协作 Todo 回传，飞书话题会收到录入和派工回执。"
            : "开启后，绑定接收人在此群新发起的任务可自动向原话题回复一次最终结果。关闭或重绑后，新提交的结果需要审批。已有审批仍需手动处理。")}
        </div>
      </details>
    </Modal>
  );
}
