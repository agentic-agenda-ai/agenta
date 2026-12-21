import {
  ArchiveIcon,
  ArchiveRestoreIcon,
  BotIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CodeXmlIcon,
  CopyIcon,
  FileCheck2Icon,
  FilePenLineIcon,
  GroupIcon,
  PencilIcon,
  PlusIcon,
  SearchIcon,
  ShapesIcon,
  Trash2Icon,
  TriangleAlertIcon,
} from "lucide-react";
import { ModelSelect } from "./ModelControls";
import { CodexAccountSelect } from "./CodexAccounts";
import { t } from "../lib/i18n";
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { CodexAccount, AddGroupMemberParams, Agent, AgentPermissions, Bootstrap, CreateAgentParams, Group, Membership, RuntimeKind, Session, UpdateMembershipParams } from "../protocol";
import { useApp } from "../state";
import {
  isElevatedMode,
  nativeModeDescription,
  nativeModeLabel,
} from "../lib/antigravityPermissions";
import { effectiveDefaultPermissionMode } from "../lib/permissionModes";
import { permissionModeChoicesFromRuntime } from "../lib/runtimeModeOption";
import { effortBucket, formatEffortLabel, runtimeLabel } from "../lib/format";
import {
  runtimeCapabilities,
  supportsAccountIsolation,
  usesNativeTurnOptions,
} from "../lib/runtimeCapabilities";
import {
  agentPermissionModeOptions,
  defaultPermissionModeChange,
  modeChoicesFromCatalog,
  resolvePermissionModeChoice,
  type AgentPermissionChoice,
  type AgentPermissionCatalog,
} from "./agentPermissionMode";
import "./agentPermissionMode.css";
import { AddGroupIcon, GroupBadge, UnsetIcon } from "./choiceIcons";
import { defaultModeSelectorLabel } from "./chat/ComposerPermissions";
import { ChoiceSelect, ToggleSwitch, type ChoiceOption } from "./ChoiceControls";
import { EditAgentSkillsModal } from "./EditAgentSkillsModal";
import { EditBotModal } from "./EditBotModal";
import { EntityRemovalModal, type RemovalIntent } from "./EntityRemovalModal";
import { GroupFormModal } from "./GroupsView";
import { SkillPicker } from "./SkillPicker";
import { RuntimeIcon } from "./RuntimeIcon";
import { Avatar, EmptyState, Modal } from "./ui";
import { SettingsDisclosure, SettingsPage } from "./SettingsPage";
import { SpaceWorkerSettings } from "./SpaceWorkerSettings";

const templateIcons = { dev: CodeXmlIcon, review: FileCheck2Icon, research: SearchIcon, pm: FilePenLineIcon };

const AGENT_COLORS = ["#30d158", "#0a84ff", "#bf5af2", "#ff9f0a", "#ff453a", "#64d2ff", "#ff375f"];
const DUTY_HINT = "10~20 字路由标签，如：主力编码与定向单测 / 只读对抗审查与排版 QA";

const AGENT_TEMPLATES: ReadonlyArray<{
  id: keyof typeof templateIcons;
  label: string;
  title: string;
  color: string;
  systemPrompt: string;
  permissions: AgentPermissions;
}> = [
  {
    id: "dev",
    label: "全栈开发",
    title: "全栈开发工程师",
    color: "#0a84ff",
    systemPrompt: "你是一名务实的软件工程师。先阅读相关代码，再小步修改并运行测试验证结果。",
    permissions: { canWrite: true, canNetwork: true, canRunCommands: true, allowedMachines: ["local"] },
  },
  {
    id: "review",
    label: "只读审查",
    title: "代码审查专家",
    color: "#bf5af2",
    systemPrompt: "只读审查代码与架构，不修改文件。按严重程度列出有文件证据的问题、影响和验证建议。",
    permissions: { canWrite: false, canNetwork: false, canRunCommands: true, allowedMachines: ["local"] },
  },
  {
    id: "research",
    label: "调研分析",
    title: "技术调研顾问",
    color: "#ff9f0a",
    systemPrompt: "你负责调研问题根因与方案权衡，输出简洁结论、依据和可执行建议。",
    permissions: { canWrite: false, canNetwork: true, canRunCommands: false, allowedMachines: ["local"] },
  },
  {
    id: "pm",
    label: "需求整理",
    title: "需求拆解助手",
    color: "#30d158",
    systemPrompt: "你负责把用户的零散输入整理为目标明确、标准可验收的工作项，缺失关键约束时先提问澄清。",
    permissions: { canWrite: true, canNetwork: true, canRunCommands: false, allowedMachines: ["local"] },
  },
];

const ELEVATED_MODE_RISK = "高风险模式：将跳过权限确认或关闭沙箱，请仅在可信任务中使用。";
const UNREPORTED_MODE_NOTE = "当前运行时未报告此模式；新会话可能回退到运行时默认。";

function useAgentModeChoices(
  agent: Agent | undefined,
  runtime: RuntimeKind,
  enabled: boolean,
  accountId?: string | null,
) {
  const { rpc, bootstrap } = useApp();
  const normalizedAccountId = accountId?.trim() || null;
  const fallbackChoices = useMemo(() => {
    const choices = permissionModeChoicesFromRuntime(
      runtime, bootstrap?.runtimes, bootstrap?.codexAccounts, normalizedAccountId,
    );
    return choices.length ? choices : undefined;
  }, [bootstrap?.codexAccounts, bootstrap?.runtimes, normalizedAccountId, runtime]);
  const probeAccountId = agent?.codexAccountId?.trim() || null;
  const capabilities = runtimeCapabilities(
    runtime, bootstrap?.runtimes, bootstrap?.codexAccounts, normalizedAccountId,
  );
  // An account-isolated catalog probe resolves the probe Agent's bound account.
  // Never show another account's modes when the form targets a different account.
  const accountMatches = !supportsAccountIsolation(capabilities)
    || normalizedAccountId === probeAccountId;
  const key = agent && enabled
    ? JSON.stringify([agent.id, runtime, agent.updatedAt, probeAccountId, normalizedAccountId])
    : undefined;
  const [state, setState] = useState<{
    key: string;
    choices: AgentPermissionChoice[];
    failed?: boolean;
  }>();
  useEffect(() => {
    if (!agent || !key || !enabled || !accountMatches || state?.key === key) return;
    let active = true;
    void rpc<AgentPermissionCatalog>("runtime.conversationCatalog", {
      agentId: agent.id,
      todoId: null,
      workspaceId: null,
      groupId: null,
      temporaryWorkspace: true,
      runtimeOverride: runtime !== agent.runtime ? runtime : null,
      includeCommands: false,
    }, { quiet: true }).then((catalog) => {
      if (active) setState({ key, choices: modeChoicesFromCatalog(catalog), failed: catalog.status === "unavailable" });
    }).catch(() => {
      if (active) setState({ key, choices: [], failed: true });
    });
    return () => { active = false; };
  }, [accountMatches, agent, enabled, key, rpc, runtime, state?.key]);
  const catalogChoices = accountMatches && state && state.key === key && !state.failed
    ? state.choices : undefined;
  return catalogChoices ?? fallbackChoices;
}

function nativeModeChoice(choice: AgentPermissionChoice) {
  return {
    value: choice.value,
    name: choice.name ?? undefined,
    description: choice.description ?? undefined,
  };
}

function agentDefaultModeSelectOptions(
  options: ReadonlyArray<ReturnType<typeof agentPermissionModeOptions>[number]>,
): ChoiceOption<string>[] {
  return options.map((option) => {
    const modeChoice = option.choice ? nativeModeChoice(option.choice) : undefined;
    const label = modeChoice
      ? nativeModeLabel(modeChoice)
      : nativeModeLabel({ value: option.value });
    const baseDetail = [
      modeChoice ? nativeModeDescription(modeChoice) : "",
      option.historical ? t(UNREPORTED_MODE_NOTE) : "",
    ].filter(Boolean).join(" ");
    const risk = option.elevated ? t(ELEVATED_MODE_RISK) : "";
    const detail = risk && !baseDetail.includes(risk)
      ? [baseDetail, risk].filter(Boolean).join(" ")
      : baseDetail;
    return {
      value: option.value,
      label,
      detail,
      icon: option.elevated ? <TriangleAlertIcon size={14} aria-hidden="true" /> : undefined,
      disabled: option.disabled,
    };
  });
}

export function AgentsView({ initialWorkerAgentId, onOpenSession, onOpenGroup, onOpenRemovalSession }: {
  initialWorkerAgentId?: string;
  onOpenSession: (sessionId: string) => void;
  onOpenGroup?: (groupId: string) => void;
  onOpenRemovalSession?: (session: Session) => void;
}) {
  const { bootstrap, rpc, refresh, toast } = useApp();
  const allAgents = bootstrap?.agents ?? [];
  const activeAgents = allAgents.filter((agent) => !agent.archived);
  const archivedAgents = allAgents.filter((agent) => agent.archived);
  const [selectedId, setSelectedId] = useState<string | null>(initialWorkerAgentId ?? activeAgents[0]?.id ?? null);
  const workerPanel = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (initialWorkerAgentId) workerPanel.current?.scrollIntoView({ block: "start" });
  }, [initialWorkerAgentId]);
  const [creating, setCreating] = useState(false);
  const [editingAgentId, setEditingAgentId] = useState<string | null>(null);
  const [editingSkillsId, setEditingSkillsId] = useState<string | null>(null);
  const [editingBotId, setEditingBotId] = useState<string | null>(null);
  const [groupSetup, setGroupSetup] = useState<{ agent: Agent; creating: boolean }>();
  const [removal, setRemoval] = useState<{ intent: RemovalIntent; agent: Agent } | null>(null);
  const [cloning, setCloning] = useState(false);
  const [restoring, setRestoring] = useState(false);
  const selected = allAgents.find((agent) => agent.id === selectedId)
    ?? activeAgents.find((agent) => agent.id === bootstrap?.settings.defaultAgentId)
    ?? activeAgents[0]
    ?? archivedAgents[0];
  const editingAgent = allAgents.find((agent) => agent.id === editingAgentId);
  const editingSkills = allAgents.find((agent) => agent.id === editingSkillsId);
  const editingBot = allAgents.find((agent) => agent.id === editingBotId);

  async function cloneAgent(agent: Agent) {
    if (cloning) return;
    setCloning(true);
    try {
      const cloned = await rpc<Agent>("agent.clone", { agentId: agent.id });
      await refresh();
      setSelectedId(cloned.id);
      toast(t("已复制 Agent「{0}」", cloned.name), "success");
    } catch {
      // The RPC surfaces the error.
    } finally {
      setCloning(false);
    }
  }

  async function restoreAgent(agent: Agent) {
    if (restoring) return;
    setRestoring(true);
    try {
      await rpc<Bootstrap>("agent.setArchived", { agentId: agent.id, archived: false });
      await refresh();
      setSelectedId(agent.id);
      toast(t("已恢复 Agent「{0}」", agent.name), "success");
    } catch {
      // The RPC surfaces the error.
    } finally {
      setRestoring(false);
    }
  }

  return (
    <>
      <SettingsPage
        wide
        title={t("Agent 库")}
        subtitle={t("为每个 Agent 设置账号、模型、技能和权限，再按职责加入小组。")}
        action={(
          <button className="primary-button" onClick={() => setCreating(true)}><PlusIcon size={15} aria-hidden="true" />{t("新建 Agent")}</button>
        )}
      >
        {selected ? (
          <AgentLibraryPanel
            activeAgents={activeAgents}
            archivedAgents={archivedAgents}
            selected={selected}
            codexAccounts={bootstrap?.codexAccounts}
            onSelect={setSelectedId}
            title={selected.name}
            subtitle={[...new Set([selected.title, selected.description].filter(Boolean))].join(" · ")}
            action={(
              <div className="settings-entity-actions">
                <button className="ghost-button" type="button"
                  disabled={Boolean(selected.archived) || cloning} onClick={() => void cloneAgent(selected)}>
                  <CopyIcon size={14} aria-hidden="true" />{t(cloning ? "复制中…" : "复制")}
                </button>
                <button className="ghost-button" type="button"
                  disabled={Boolean(selected.archived)} onClick={() => setEditingAgentId(selected.id)}>
                  <PencilIcon size={14} aria-hidden="true" />{t("编辑")}
                </button>
              </div>
            )}
            footer={(
              <>
                {selected.archived ? (
                  <button className="ghost-button" type="button" disabled={restoring}
                    onClick={() => void restoreAgent(selected)}>
                    <ArchiveRestoreIcon size={14} aria-hidden="true" />{t(restoring ? "恢复中…" : "恢复 Agent")}
                  </button>
                ) : (
                  <button className="ghost-button" type="button"
                    onClick={() => setRemoval({ intent: "archive", agent: selected })}>
                    <ArchiveIcon size={14} aria-hidden="true" />{t("归档 Agent")}
                  </button>
                )}
                <button className="settings-entity-delete" type="button"
                  onClick={() => setRemoval({ intent: "delete", agent: selected })}>
                  <Trash2Icon size={13} aria-hidden="true" />{t("删除 Agent")}
                </button>
              </>
            )}
          >
            <AgentDetails
              agent={selected}
              onOpenGroup={onOpenGroup}
              editSkills={() => setEditingSkillsId(selected.id)}
              editBot={() => setEditingBotId(selected.id)}
              editGroups={(creating) => setGroupSetup({ agent: selected, creating })}
            />
            {!window.agenta?.remoteId ? (
              <div ref={workerPanel}>
                <SpaceWorkerSettings key={selected.id} agent={selected} onOpenSession={onOpenSession} />
              </div>
            ) : null}
          </AgentLibraryPanel>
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
      {removal ? (
        <EntityRemovalModal
          key={`${removal.agent.id}:${removal.intent}`}
          target={{ kind: "agent", agent: removal.agent }}
          intent={removal.intent}
          onClose={() => setRemoval(null)}
          onOpenSession={onOpenRemovalSession}
          onCompleted={({ action, id }) => {
            if (action !== "deleted") {
              setSelectedId(id);
              return;
            }
            const index = activeAgents.findIndex((agent) => agent.id === id);
            const remaining = activeAgents.filter((agent) => agent.id !== id);
            const next = remaining[Math.min(Math.max(index, 0), Math.max(remaining.length - 1, 0))]
              ?? archivedAgents.find((agent) => agent.id !== id);
            setSelectedId(next?.id ?? null);
          }}
        />
      ) : null}
    </>
  );
}

function AgentLibraryPanel({
  activeAgents, archivedAgents, selected, codexAccounts, onSelect, title, subtitle, action, footer, children,
}: {
  activeAgents: Agent[];
  archivedAgents: Agent[];
  selected: Agent;
  codexAccounts?: Bootstrap["codexAccounts"];
  onSelect: (id: string) => void;
  title: string;
  subtitle?: string;
  action?: ReactNode;
  footer?: ReactNode;
  children: ReactNode;
}) {
  const detailId = useId();
  const titleId = `${detailId}-title`;
  const [archivedOpen, setArchivedOpen] = useState(false);

  useEffect(() => {
    if (selected.archived) setArchivedOpen(true);
  }, [selected.archived, selected.id]);

  function itemSubtitle(agent: Agent) {
    return [
      codexAccounts?.find((account) => account.id === agent.codexAccountId)?.name ?? runtimeLabel[agent.runtime],
      agent.model,
    ].join(" · ");
  }

  function renderRow(agent: Agent, archived: boolean) {
    const subtitle = itemSubtitle(agent);
    return (
      <button
        className="settings-entity-row"
        data-agent-id={agent.id}
        data-has-badge={archived ? "" : undefined}
        type="button"
        aria-pressed={agent.id === selected.id}
        aria-controls={detailId}
        onClick={() => onSelect(agent.id)}
      >
        <span className="settings-entity-icon" aria-hidden="true"><Avatar name={agent.name} color={agent.color} /></span>
        <span className="settings-entity-label">
          <strong data-tooltip={agent.name} data-tooltip-overflow="">{agent.name}</strong>
          <span className="settings-row-meta" data-tooltip={subtitle} data-tooltip-overflow="">{subtitle}</span>
        </span>
        {archived ? <span className="settings-entity-badge"><span className="chip dim">{t("已归档")}</span></span> : null}
      </button>
    );
  }

  return (
    <div className="settings-panel settings-entity-panel">
      <ul className="settings-entity-list" aria-label={t("Agent 列表")}>
        {activeAgents.map((agent) => <li key={agent.id}>{renderRow(agent, false)}</li>)}
        {archivedAgents.length > 0 ? (
          <li className="settings-entity-archived">
            <button
              type="button"
              className="settings-entity-archived-toggle"
              aria-expanded={archivedOpen}
              onClick={() => setArchivedOpen((open) => !open)}
            >
              {archivedOpen
                ? <ChevronDownIcon size={13} aria-hidden="true" />
                : <ChevronRightIcon size={13} aria-hidden="true" />}
              <span>{t("已归档 Agent（{0}）", archivedAgents.length)}</span>
            </button>
            {archivedOpen ? (
              <ul className="settings-entity-archived-list" aria-label={t("已归档 Agent")}>
                {archivedAgents.map((agent) => <li key={agent.id}>{renderRow(agent, true)}</li>)}
              </ul>
            ) : null}
          </li>
        ) : null}
      </ul>
      <article className="settings-entity-detail" id={detailId} key={selected.id} aria-labelledby={titleId}>
        <header className="settings-entity-heading">
          <div>
            <h2 id={titleId}>
              {title}
              {selected.archived ? <span className="chip dim entity-archived-chip">{t("已归档")}</span> : null}
            </h2>
            {subtitle ? <p className="settings-row-meta">{subtitle}</p> : null}
          </div>
          {action}
        </header>
        <div className="settings-entity-body">
          {children}
          {footer ? <footer className="settings-entity-footer">{footer}</footer> : null}
        </div>
      </article>
    </div>
  );
}

function AgentDetails({ agent, onOpenGroup, editSkills, editBot, editGroups }: {
  agent: Agent;
  onOpenGroup?: (groupId: string) => void;
  editSkills: () => void;
  editBot: () => void;
  editGroups: (creating: boolean) => void;
}) {
  const { bootstrap, rpc, refresh, toast, connection } = useApp();
  const [savingSetting, setSavingSetting] = useState(false);
  const [editingDuty, setEditingDuty] = useState<{ membershipId: string; duty: string } | null>(null);
  const [savingDuty, setSavingDuty] = useState(false);
  const [leavingMembershipId, setLeavingMembershipId] = useState<string | null>(null);
  const { bot, skillIsolation } = agent;
  const capabilities = runtimeCapabilities(agent.runtime, bootstrap?.runtimes, bootstrap?.codexAccounts, agent.codexAccountId);
  const modeChoices = useAgentModeChoices(agent, agent.runtime, connection === "online", agent.codexAccountId);
  const defaultModeFieldLabel = defaultModeSelectorLabel(modeChoices ?? []);
  const effectiveMode = effectiveDefaultPermissionMode(agent);
  const modeDisplay = resolvePermissionModeChoice(effectiveMode, modeChoices);
  const modeOptions = agentPermissionModeOptions(modeChoices, effectiveMode, isElevatedMode);
  const defaultModeLabel = modeDisplay.mode
    ? (modeDisplay.choice
      ? nativeModeLabel(nativeModeChoice(modeDisplay.choice))
      : nativeModeLabel({ value: modeDisplay.mode }))
    : t("跟随运行时默认");
  const defaultModeElevated = Boolean(modeDisplay.mode
    && (modeDisplay.choice?.elevated || isElevatedMode(modeDisplay.mode)));
  const hasDefaultModeRow = Boolean(modeDisplay.mode || modeOptions.length > 0);
  const launchOnlyModes = modeOptions.some((option) => option.choice?.switchScope === "launch_only");
  const memberships = (bootstrap?.memberships ?? []).filter((entry) => entry.agentId === agent.id);
  const canJoinGroup = bootstrap?.groups.some((group) => !group.archived && !memberships.some((entry) => entry.groupId === group.id));
  const groupBusy = savingDuty || leavingMembershipId !== null;
  const botGroupName = bot?.groupId
    ? bootstrap?.groups.find((group) => group.id === bot.groupId)?.name ?? t("当前小组不可用")
    : t("默认小组");

  async function toggleGlobalMemory(next: boolean) {
    if (savingSetting) return;
    setSavingSetting(true);
    try {
      await rpc("agent.update", {
        agentId: agent.id,
        inheritGlobalMemory: next,
      });
      await refresh();
      toast(t(next ? "已开启继承全局公共记忆" : "已关闭继承全局公共记忆"), "success");
    } catch {
      // handled by rpc
    } finally {
      setSavingSetting(false);
    }
  }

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

  async function leaveGroup(membership: Membership) {
    if (groupBusy || agent.archived) return;
    setLeavingMembershipId(membership.id);
    try {
      await rpc<Group>("group.removeMember", { groupId: membership.groupId, agentId: agent.id });
      if (editingDuty?.membershipId === membership.id) setEditingDuty(null);
      await refresh();
      toast(t("已退出小组"), "success");
    } catch {
      // handled by rpc
    } finally {
      setLeavingMembershipId(null);
    }
  }

  return (
    <>
      {agent.archived ? (
        <div className="entity-archived-note" role="status">
          <ArchiveIcon size={14} aria-hidden="true" />
          <span>{t("这个 Agent 已归档。恢复后可继续用于新建 Todo、会话和派工。")}</span>
        </div>
      ) : null}
      <div className="settings-entity-block">
        <h3>{t("行为指令（系统提示词）")}<span className="role-scope">{t("注入模型")}</span></h3>
        <p className="agent-form-help">
          {t("跨项目通用的角色专长、输出风格与基础红线；修改后仅对新会话或交接后生效。项目工程规则请写到仓库 AGENTS.md 或「项目记忆（常驻规则）」，多人协作流程请写到「组规」。")}
        </p>
        {agent.systemPrompt?.trim() ? (
          <div className="settings-detail-text">{agent.systemPrompt}</div>
        ) : (
          <div className="settings-row-meta">{t("未设置行为指令（将按默认助手风格执行，不影响查看下方配置与技能）。")}</div>
        )}
      </div>
      <div className="settings-entity-block">
        <h3>{t("运行时与模型")}</h3>
        <dl className="settings-data">
          <dt>{t("运行时")}</dt>
          <dd>
            <span className="agent-runtime-inline">
              <RuntimeIcon runtime={agent.runtime} size={14} />
              <span>{runtimeLabel[agent.runtime]}</span>
              {bootstrap?.runtimes.some((entry) => entry.kind === agent.runtime && entry.enabled === false)
                && <span className="muted">{t("已停用")}</span>}
            </span>
          </dd>
          {supportsAccountIsolation(capabilities) ? <>
            <dt>{t("Codex 账号")}</dt>
            <dd>{agent.codexAccountId
              ? bootstrap?.codexAccounts?.find((a) => a.id === agent.codexAccountId)?.name ?? t("账号不可用")
              : t("默认账号")}</dd>
          </> : null}
          <dt>{t("模型")}</dt>
          <dd><code>{agent.model}</code></dd>
          <dt>{t("思考强度")}</dt>
          <dd>{formatEffortLabel(agent.reasoningEffort ?? agent.effort)}</dd>
          {hasDefaultModeRow ? (
            <>
              <dt>{defaultModeFieldLabel}</dt>
              <dd>
                <span className="agent-mode-value" data-agent-default-mode={modeDisplay.mode ?? ""}>
                  {defaultModeElevated ? <TriangleAlertIcon size={14} aria-hidden="true" /> : null}
                  <span>{defaultModeLabel}</span>
                </span>
              </dd>
            </>
          ) : null}
        </dl>
        {modeDisplay.unsupported ? (
          <p className="agent-permission-note settings-row-meta">{t(UNREPORTED_MODE_NOTE)}</p>
        ) : null}
        {launchOnlyModes ? (
          <p className="agent-permission-note settings-row-meta">{t("仅用于新会话和 Todo 自动开工。已有会话保留原权限。")}</p>
        ) : null}
        {defaultModeElevated ? (
          <p className="agent-permission-note settings-row-meta agent-mode-risk" role="note" data-agent-mode-risk="">
            <TriangleAlertIcon size={14} aria-hidden="true" />
            <span>{t(ELEVATED_MODE_RISK)}</span>
          </p>
        ) : null}
      </div>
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
        <button className="ghost-button" onClick={editSkills}><ShapesIcon size={14} aria-hidden="true" />{t("编辑技能")}</button>
      </div>
      <div className="settings-entity-block">
        <label className="skill-row">
          <span className="skill-row-text">
            <span>{t("继承全局公共记忆")}</span>
            <span className="skill-note">{t("开启后自动加载全局公共记忆；关闭后仅使用项目与当前 Todo 记忆。")}</span>
          </span>
          <ToggleSwitch checked={agent.inheritGlobalMemory !== false} disabled={savingSetting} onChange={(value) => void toggleGlobalMemory(value)} />
        </label>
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
          <BotIcon size={14} aria-hidden="true" />{t(bot ? "编辑绑定" : "绑定飞书 Bot")}
        </button>
      </div>
      <div className="settings-entity-block">
        <div className="agent-setting-action">
          <div>
            <h3>{t("所在小组")}</h3>
            {!memberships.length ? <div className="settings-row-meta">{t("还没有加入小组。")}</div> : null}
          </div>
          <button className="ghost-button" type="button" disabled={Boolean(agent.archived)}
            onClick={() => editGroups(!canJoinGroup)}>
            <GroupIcon size={14} aria-hidden="true" />{t(canJoinGroup ? "加入小组" : "新建小组")}
          </button>
        </div>
        {memberships.map((membership) => {
          const group = bootstrap?.groups.find((entry) => entry.id === membership.groupId);
          const editing = editingDuty?.membershipId === membership.id;
          const leaving = leavingMembershipId === membership.id;
          const disabled = Boolean(agent.archived) || groupBusy;
          return (
            <div
              className="settings-member"
              key={membership.id}
              data-group-id={membership.groupId}
              data-membership-id={membership.id}
            >
              <div className="settings-member-copy">
                <div className="settings-member-title">
                  {group ? (
                    <button
                      className="group-link"
                      type="button"
                      onClick={() => onOpenGroup?.(group.id)}
                    >
                      <span aria-hidden="true">{group.emoji}</span> {group.name}
                    </button>
                  ) : (
                    <strong>{t("已删除的小组")}</strong>
                  )}
                  {group?.archived ? <span className="chip dim">{t("已归档")}</span> : null}
                </div>
                <div className="settings-row-meta">{membership.duty?.trim() || t("未配置组内职责")}</div>
                {editing ? (
                  <div className="member-duty-edit">
                    <input
                      className="text-input"
                      aria-label={t("{0} 的职责", group?.name ?? membership.groupId)}
                      value={editingDuty.duty}
                      onChange={(event) => setEditingDuty({ membershipId: membership.id, duty: event.target.value })}
                      placeholder={t(DUTY_HINT)}
                    />
                    <button className="primary-button" type="button" disabled={savingDuty}
                      onClick={() => void saveDuty(membership)}>
                      {t(savingDuty ? "保存中…" : "保存")}
                    </button>
                    <button className="ghost-button" type="button" disabled={savingDuty}
                      onClick={() => setEditingDuty(null)}>
                      {t("取消")}
                    </button>
                  </div>
                ) : null}
                {membership.extraSkills.length > 0 ? (
                  <div className="settings-row-meta">{t("额外技能")} · {membership.extraSkills.join("、")}</div>
                ) : null}
              </div>
              <div className="settings-member-actions">
                {!editing ? (
                  <button
                    className="ghost-button"
                    type="button"
                    disabled={disabled}
                    onClick={() => setEditingDuty({ membershipId: membership.id, duty: membership.duty })}
                  >
                    {t("改职责")}
                  </button>
                ) : null}
                {membership.role !== "lead" && !editing ? (
                  <button
                    className="ghost-button"
                    type="button"
                    disabled={disabled}
                    onClick={() => void leaveGroup(membership)}
                  >
                    {t(leaving ? "移出中…" : "退出小组")}
                  </button>
                ) : null}
                <span className="chip dim">{t(membership.role === "lead" ? "组长" : "成员")}</span>
              </div>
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
  const groups = (bootstrap?.groups ?? []).filter((group) => !group.archived && !joined.has(group.id));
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
          {groups.length ? (
            <button className="primary-button" type="button" disabled={!selected || saving} onClick={() => void join()}>
              {t(saving ? "保存中…" : "加入小组")}
            </button>
          ) : (
            <button className="primary-button" type="button" disabled={saving} onClick={onCreate}>
              {t("新建小组")}
            </button>
          )}
        </>
      }
    >
      {groups.length ? (
        <div>
          <label className="field-label" htmlFor="join-agent-group">{t("小组")}</label>
          <ChoiceSelect
            id="join-agent-group"
            value={selected?.id ?? ""}
            actions={[{
              id: "create-group",
              label: t("新建小组…"),
              icon: <AddGroupIcon />,
              disabled: saving,
              onSelect: onCreate,
            }]}
            options={[
              { value: "", label: t("选择小组"), icon: <UnsetIcon /> },
              ...groups.map((group) => ({
                value: group.id,
                label: group.name,
                icon: <GroupBadge emoji={group.emoji} />,
              })),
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

export function AgentFormModal({
  agent,
  onClose,
  onSaved,
}: {
  agent?: Agent;
  onClose: () => void;
  onSaved: (agent: Agent) => Promise<void>;
}) {
  const { bootstrap, rpc, connection } = useApp();
  const fieldId = useId();
  const skillLabelId = useId();
  const runtimes = (bootstrap?.runtimes ?? []).filter(
    (runtime) => runtime.enabled !== false && runtime.available && runtime.adapterReady,
  );
  const [templateId, setTemplateId] = useState<string | null>(null);
  const [name, setName] = useState(agent?.name ?? "");
  const [title, setTitle] = useState(agent?.title ?? "");
  const [description, setDescription] = useState(agent?.description ?? "");
  const [color, setColor] = useState(agent?.color ?? AGENT_COLORS[0]);
  const [runtime, setRuntime] = useState<RuntimeKind>(
    agent?.runtime ?? runtimes[0]?.kind ?? bootstrap?.runtimes[0]?.kind ?? "codex",
  );
  const [accountId, setAccountId] = useState(agent?.codexAccountId ?? "");
  const [model, setModel] = useState(
    agent?.model ??
      runtimes[0]?.models.find((entry) => entry.isDefault)?.id ??
      runtimes[0]?.models[0]?.id ??
      "",
  );
  const [reasoningEffort, setReasoningEffort] = useState<string>(
    agent?.reasoningEffort ?? agent?.effort ?? "medium",
  );
  const [initialDefaultMode] = useState<string | undefined>(() =>
    agent ? effectiveDefaultPermissionMode(agent) : undefined);
  const [defaultMode, setDefaultMode] = useState<string | undefined>(initialDefaultMode);
  const [defaultModeDirty, setDefaultModeDirty] = useState(false);
  const [systemPrompt, setSystemPrompt] = useState(agent?.systemPrompt ?? "");
  const [permissions, setPermissions] = useState<AgentPermissions>(
    agent
      ? {
          canWrite: agent.permissions?.canWrite === true,
          canRunCommands: agent.permissions?.canRunCommands === true,
          canNetwork: agent.permissions?.canNetwork === true,
          allowedMachines: Array.isArray(agent.permissions?.allowedMachines) ? agent.permissions.allowedMachines : [],
        }
      : { canWrite: true, canNetwork: true, canRunCommands: true, allowedMachines: ["local"] },
  );
  const [skillIsolation, setSkillIsolation] = useState(agent?.skillIsolation ?? false);
  const [skills, setSkills] = useState<string[]>(agent?.skills ?? []);
  const [inheritGlobalMemory, setInheritGlobalMemory] = useState(agent?.inheritGlobalMemory ?? true);
  const [saving, setSaving] = useState(false);
  const capabilities = runtimeCapabilities(runtime, runtimes, bootstrap?.codexAccounts, accountId);
  const initialRuntime = agent?.runtime ?? runtime;
  // The catalog RPC needs an existing Agent id; probe with the default Agent when creating.
  const probeAgent = agent
    ?? bootstrap?.agents.find((entry) => entry.id === bootstrap.settings.defaultAgentId)
    ?? bootstrap?.agents[0];
  const modeChoices = useAgentModeChoices(probeAgent, runtime, connection === "online", accountId);
  const defaultModeFieldLabel = defaultModeSelectorLabel(modeChoices ?? []);
  const modeOptions = agentPermissionModeOptions(modeChoices, defaultMode, isElevatedMode);
  const defaultModeSelectOptions: ChoiceOption<string>[] = [
    { value: "", label: t("跟随运行时默认") },
    ...agentDefaultModeSelectOptions(modeOptions),
  ];
  const selectedModeOption = modeOptions.find((option) => option.value === (defaultMode?.trim() || ""));
  const hasDefaultModeSelector = modeOptions.length > 0;
  const hasLaunchOnlyModes = modeOptions.some((option) => option.choice?.switchScope === "launch_only");

  const selectedRuntime = supportsAccountIsolation(capabilities) && accountId
    ? bootstrap?.codexAccounts?.find((account) => account.id === accountId)?.runtime
    : runtimes.find((entry) => entry.kind === runtime);
  const runtimeOptions: { value: RuntimeKind; label: string; disabled?: boolean }[] =
    runtimes.map((entry) => ({ value: entry.kind, label: runtimeLabel[entry.kind] }));
  if (agent && runtime === agent.runtime && !runtimeOptions.some((option) => option.value === runtime)) {
    const disabled = bootstrap?.runtimes.some((entry) => entry.kind === runtime && entry.enabled === false);
    runtimeOptions.unshift({ value: runtime, label: disabled
      ? t("{0}（已停用）", runtimeLabel[runtime]) : t("{0}（当前不可用）", runtimeLabel[runtime]) });
  }
  if (!agent && runtimeOptions.length === 0) {
    runtimeOptions.push({ value: runtime, label: t("未检测到可用运行时"), disabled: true });
  }
  const selectedModelInfo = selectedRuntime?.models.find((entry) => entry.id === model);
  const effortChoices = selectedModelInfo?.efforts.length
    ? selectedModelInfo.efforts
    : ["low", "medium", "high"];
  const activeEffort = effortChoices.includes(reasoningEffort)
    ? reasoningEffort
    : selectedModelInfo?.defaultEffort && effortChoices.includes(selectedModelInfo.defaultEffort)
      ? selectedModelInfo.defaultEffort
      : effortChoices.includes("medium")
        ? "medium"
        : effortChoices[0];

  function applyTemplate(preset: (typeof AGENT_TEMPLATES)[number]) {
    setTemplateId(preset.id);
    if (!title.trim() || AGENT_TEMPLATES.some((entry) => t(entry.title) === title.trim())) {
      setTitle(t(preset.title));
    }
    if (!systemPrompt.trim() || AGENT_TEMPLATES.some((entry) => t(entry.systemPrompt) === systemPrompt.trim())) {
      setSystemPrompt(t(preset.systemPrompt));
    }
    setColor(preset.color);
    setPermissions({ ...preset.permissions, allowedMachines: [...permissions.allowedMachines] });
  }

  function changeRuntime(kind: RuntimeKind) {
    if (kind !== runtime) {
      // A mode id from the previous runtime must not leak into the new one.
      setDefaultMode(undefined);
      setDefaultModeDirty(true);
    }
    setRuntime(kind);
    setAccountId("");
    const info = runtimes.find((entry) => entry.kind === kind);
    const preferred = info?.models.find((entry) => entry.isDefault) ?? info?.models[0];
    setModel(preferred?.id ?? "");
    const nextEfforts = preferred?.efforts.length ? preferred.efforts : ["low", "medium", "high"];
    if (!nextEfforts.includes(reasoningEffort)) {
      setReasoningEffort(preferred?.defaultEffort ?? nextEfforts[0]);
    }
  }

  function changeAccount(id: string, account?: CodexAccount) {
    if (id !== accountId) {
      // A permission mode belongs to one runtime account. Do not carry the
      // previous account's default over to the newly selected one.
      setDefaultMode(undefined);
      setDefaultModeDirty(true);
    }
    setAccountId(id);
    const models = (account?.runtime ?? runtimes.find((entry) =>
      supportsAccountIsolation(runtimeCapabilities(entry.kind, runtimes, bootstrap?.codexAccounts))))?.models ?? [];
    const next = models.find((entry) => entry.id === model) ?? models.find((entry) => entry.isDefault) ?? models[0];
    setModel(next?.id ?? "");
    setReasoningEffort(next?.efforts.includes(activeEffort) ? activeEffort : next?.defaultEffort ?? next?.efforts[0] ?? "medium");
  }

  function changeModel(nextModel: string) {
    setModel(nextModel);
    const info = selectedRuntime?.models.find((entry) => entry.id === nextModel);
    const nextEfforts = info?.efforts.length ? info.efforts : ["low", "medium", "high"];
    if (!nextEfforts.includes(reasoningEffort)) {
      setReasoningEffort(info?.defaultEffort ?? nextEfforts[0]);
    }
  }

  async function save() {
    if (saving || connection !== "online" || !name.trim() || !model.trim()) return;
    setSaving(true);
    try {
      const defaultModeChange = defaultPermissionModeChange({
        isCreate: !agent,
        initialMode: initialDefaultMode,
        initialRuntime,
        runtime,
        selectedMode: defaultMode,
        dirty: defaultModeDirty,
      });
      const clearingDefaultMode = defaultModeChange.include && defaultModeChange.value === null;
      const payload = {
        name: name.trim(),
        title: title === agent?.title ? null : title.trim(),
        description: description === agent?.description ? null : description,
        color,
        runtime,
        codexAccountId: supportsAccountIsolation(capabilities) ? accountId : undefined,
        model: model.trim(),
        effort: effortBucket(activeEffort),
        reasoningEffort: activeEffort,
        approvalReviewer: usesNativeTurnOptions(capabilities) && !clearingDefaultMode
          ? (agent?.approvalReviewer ?? "user")
          : ("user" as const),
        ...(defaultModeChange.include ? { defaultPermissionMode: defaultModeChange.value } : {}),
        systemPrompt: systemPrompt === agent?.systemPrompt ? null : systemPrompt.trim(),
        permissions,
        inheritGlobalMemory,
      };
      const saved = agent
        ? await rpc<Agent>("agent.update", { agentId: agent.id, ...payload })
        : await rpc<Agent>("agent.create", {
            ...payload,
            skillIsolation,
            skills,
          } satisfies CreateAgentParams);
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
      width={600}
      initialFocus={`[id="${fieldId}-name"]`}
      onClose={onClose}
      footer={
        <>
          <button className="ghost-button" onClick={onClose}>
            {t("取消")}
          </button>
          <button className="primary-button" disabled={saving || connection !== "online" || !name.trim() || !model.trim()} onClick={() => void save()}>
            {saving ? (agent ? t("保存中…") : t("创建中…")) : agent ? t("保存") : t("创建")}
          </button>
        </>
      }
    >
      {!agent ? (
        <div>
          <div className="field-label">{t("角色模板（可选）")}</div>
          <div className="template-pills">
            {AGENT_TEMPLATES.map((preset) => {
              const Icon = templateIcons[preset.id];
              return <button
                key={preset.id}
                type="button"
                className={`template-pill${templateId === preset.id ? " active" : ""}`}
                onClick={() => applyTemplate(preset)}
              >
                <Icon size={15} aria-hidden="true" />{t(preset.label)}
              </button>;
            })}
          </div>
        </div>
      ) : null}
      <h3 className="agent-form-section">{t("基础信息（仅展示）")}</h3>
      <div className="agent-form-grid">
        <div>
          <label className="field-label" htmlFor={`${fieldId}-name`}>{t("名称")}</label>
          <input id={`${fieldId}-name`} className="text-input" value={name}
            onChange={(event) => setName(event.target.value)} placeholder={t("例如：小研")} />
        </div>
        <div>
          <label className="field-label" htmlFor={`${fieldId}-title`}>{t("一句话简介（仅展示，不发给模型）")}</label>
          <input id={`${fieldId}-title`} className="text-input" value={title}
            onChange={(event) => setTitle(event.target.value)} placeholder={t("推理优化工程师")} />
        </div>
      </div>
      <div className="agent-form-colors">
        <div className="field-label">{t("头像配色")}</div>
        <div className="color-swatches">
          <Avatar name={name.trim() || "A"} color={color} />
          {AGENT_COLORS.map((swatch) => (
            <button
              key={swatch}
              type="button"
              className={`color-swatch${color === swatch ? " active" : ""}`}
              style={{ background: swatch }}
              aria-label={swatch}
              aria-pressed={color === swatch}
              onClick={() => setColor(swatch)}
            />
          ))}
        </div>
      </div>
      {agent?.description ? (
        <SettingsDisclosure label={t("历史描述（仅展示）")}>
          <textarea aria-label={t("历史描述（仅展示）")} className="textarea agent-form-description" rows={2}
            value={description} onChange={(event) => setDescription(event.target.value)} />
        </SettingsDisclosure>
      ) : null}
      <h3 className="agent-form-section">{t("行为与能力（生效配置）")}</h3>
      <div>
        <label className="field-label" htmlFor={`${fieldId}-prompt`}>
          {t("行为指令（系统提示词）")}<span className="role-scope">{t("注入模型")}</span>
        </label>
        <textarea id={`${fieldId}-prompt`} className="textarea" rows={3} value={systemPrompt}
          onChange={(event) => setSystemPrompt(event.target.value)}
          placeholder={t("写这个 Agent 跨项目通用的角色专长、输出风格与基础红线（例如：只读代码与架构审查，只输出有文件证据的问题）")} />
        <p className="agent-form-help">
          {t("修改后仅对新会话或交接后生效。项目工程规则请写到仓库 AGENTS.md 或「项目记忆（常驻规则）」，多人协作流程请写到「组规」。")}
        </p>
      </div>
      <div className="agent-form-grid agent-form-runtime">
        <div>
          <div className="field-label" id="agent-runtime-label">{t("运行时")}</div>
          <ChoiceSelect
            aria-labelledby="agent-runtime-label"
            value={runtime}
            options={runtimeOptions}
            onChange={changeRuntime}
          />
        </div>
        {supportsAccountIsolation(capabilities) ? (
          <div>
            <div className="field-label">{t("Codex 账号")}</div>
            <CodexAccountSelect value={accountId} onChange={changeAccount} disabled={saving} />
          </div>
        ) : null}
        <div>
          <div className="field-label" id="agent-model-label">{t("模型")}</div>
          <ModelSelect labelId="agent-model-label" value={model} onChange={changeModel}
            runtime={selectedRuntime} accountId={accountId} disabled={saving} />
        </div>
        <div>
          <div className="field-label" id="agent-effort-label">{t("思考强度")}</div>
          <ChoiceSelect
            aria-labelledby="agent-effort-label"
            value={activeEffort}
            options={effortChoices.map((value) => ({ value, label: formatEffortLabel(value) }))}
            onChange={setReasoningEffort}
          />
        </div>
        {hasDefaultModeSelector ? (
          <>
            <div>
              <div className="field-label" id={`${runtime}-permission-label`}>{defaultModeFieldLabel}</div>
              <ChoiceSelect
                aria-labelledby={`${runtime}-permission-label`}
                aria-describedby={`${fieldId}-${runtime}-permission-help`}
                value={defaultMode ?? ""}
                options={defaultModeSelectOptions}
                emptyLabel={t("跟随运行时默认")}
                onChange={(value) => {
                  setDefaultMode(value || undefined);
                  setDefaultModeDirty(true);
                }}
              />
            </div>
            <p id={`${fieldId}-${runtime}-permission-help`} className="agent-form-help">
              {hasLaunchOnlyModes
                ? t("仅用于新会话和 Todo 自动开工。已有会话保留原权限。")
                : t("用于此 Agent 的新会话和 Todo 自动开工；仅列出运行时报告支持的模式。")}
            </p>
            {selectedModeOption?.historical ? (
              <p className="agent-form-help">{t(UNREPORTED_MODE_NOTE)}</p>
            ) : null}
            {selectedModeOption?.elevated ? (
              <p className="agent-form-help agent-mode-risk" role="note" data-agent-mode-risk="">
                <TriangleAlertIcon size={14} aria-hidden="true" />
                <span>{t(ELEVATED_MODE_RISK)}</span>
              </p>
            ) : null}
          </>
        ) : null}
      </div>
      {!agent ? (
        <div>
          <label className="skill-row">
            <span className="skill-row-text">
              <span id={skillLabelId}>{t("技能隔离")}</span>
              <span className="skill-note">{t("开启后仅使用所选个人技能 + 小组授予技能。")}</span>
            </span>
            <ToggleSwitch aria-labelledby={skillLabelId} checked={skillIsolation} disabled={saving} onChange={setSkillIsolation} />
          </label>
          {skillIsolation ? (
            <div style={{ marginTop: 8 }}>
              <SkillPicker runtime={runtime} codexAccountId={accountId} value={skills} onChange={setSkills} labelledBy={skillLabelId} disabled={saving} />
            </div>
          ) : null}
        </div>
      ) : null}
      <div>
        <label className="skill-row">
          <span className="skill-row-text">
            <span>{t("继承全局公共记忆")}</span>
            <span className="skill-note">{t("开启后自动加载全局公共记忆；关闭后仅使用项目与当前 Todo 记忆。")}</span>
          </span>
          <ToggleSwitch checked={inheritGlobalMemory} disabled={saving} onChange={setInheritGlobalMemory} />
        </label>
      </div>
    </Modal>
  );
}
