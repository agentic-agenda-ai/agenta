import { t } from "../lib/i18n";
import { activeAgents, activeGroups, agentOptionLabel, groupOptionLabel } from "../lib/entityLifecycle";
import { Moon } from "lucide-react";
import { useEffect, useState } from "react";
import type {
  QuietHours,
  RouterRole,
  RouterRule,
  SessionCheckoutMode,
  UpdateSettingsParams,
} from "../protocol";
import { useApp } from "../state";
import { sourceKindLabel } from "../lib/format";
import { interfaceLanguage } from "../lib/preferences";
import { useAddWorkspace } from "../lib/useAddWorkspace";
import { AddDirectoryIcon, AgentBadge, GroupBadge, UnsetIcon, WorkspaceBadge } from "./choiceIcons";
import { ChoiceSelect, ToggleSwitch } from "./ChoiceControls";
import { InterfaceLanguageSetting } from "./InterfaceSettings";
import { formatRuleMatch, RouterRuleEditor } from "./RouterRuleEditor";
import { SettingsDisclosure, SettingsPage, SettingsStatus } from "./SettingsPage";
import { StorageSettings } from "./StorageSettings";
import { TodoCommandsSettings } from "./TodoCommandsSettings";

type SettingsSection = "general" | "routing" | "sources";

const sectionHeaders = {
  general: { title: "通用", description: undefined },
  routing: { title: "路由规则", description: "优先级数值越小越先匹配，关键词 * 用于兜底。" },
  sources: { title: "来源", description: "查看飞书和 GitHub 的连接状态。" },
};

function ChiefReviewSetting() {
  const { bootstrap, rpc, refresh, toast } = useApp();
  const enabled = bootstrap?.settings.chiefReview ?? false;
  const [saving, setSaving] = useState(false);

  async function save(next: boolean) {
    setSaving(true);
    try {
      const params: UpdateSettingsParams = {
        defaultAgentId: null,
        defaultGroupId: null,
        routerAgentId: null,
        defaultWorkspaceId: null,
        clearDefaultWorkspace: null,
        theme: null,
        captureShortcut: null,
        weeklyReview: null,
        chiefReview: next,
      };
      await rpc("settings.update", params);
      await refresh();
      toast(t("设置已保存"), "success");
    } catch {
      // handled by rpc
    } finally {
      setSaving(false);
    }
  }

  return (
    <section aria-labelledby="general-chief-review-title">
      <h2 className="settings-section-title" id="general-chief-review-title">{t("交付初审")}</h2>
      <div className="settings-panel">
        <div className="setting-choice-row">
          <div className="setting-copy">
            <div className="field-label">{t("交付前总管自动初审")}</div>
            <p>{t("个人 Todo 填了「完成标准」并提交验收时，先由总管以独立只读视角核对交付物；不达标自动打回（最多 2 轮），通过后再推入「需要我」并附初审简报。")}</p>
          </div>
          <label className="settings-toggle">
            <input
              type="checkbox"
              checked={enabled}
              disabled={saving}
              onChange={(event) => void save(event.target.checked)}
            />
            <span>{enabled ? t("已开启") : t("已关闭")}</span>
          </label>
        </div>
      </div>
    </section>
  );
}

function QuietHoursSetting() {
  const { bootstrap, rpc } = useApp();
  const saved = bootstrap?.settings.quietHours ?? null;
  // The daemon stores null while disabled. Keep the last saved range for
  // re-enabling on this page, without applying an unsaved edit.
  const [previous, setPrevious] = useState<QuietHours>({ start: "22:00", end: "08:00" });
  const [draft, setDraft] = useState<QuietHours | null>(null);
  const [pending, setPending] = useState<QuietHours | null>();
  const busy = pending !== undefined;
  const enabled = Boolean(busy ? pending : saved);
  const range = saved ?? previous;
  const { start, end } = draft ?? range;
  const dirty = start !== range.start || end !== range.end;
  const problem = !start || !end ? t("请填写开始和结束时间")
    : start === end ? t("开始和结束时间不能相同") : null;
  const crossesMidnight = !problem && end < start;

  async function save(next: QuietHours | null) {
    if (busy || (next && problem)) return;
    setPending(next);
    try {
      const params: UpdateSettingsParams = {
        defaultAgentId: null,
        defaultGroupId: null,
        routerAgentId: null,
        defaultWorkspaceId: null,
        theme: null,
        captureShortcut: null,
        weeklyReview: null,
        quietHours: next,
        clearQuietHours: next === null,
      };
      // settingsUpdated supplies the canonical value without reloading the app.
      await rpc("settings.update", params);
      setPrevious(next ?? range);
      setDraft(null);
    } catch {
      // rpc reports the error. Keep any edited times available for retry.
    } finally {
      setPending(undefined);
    }
  }

  return (
    <section aria-labelledby="general-quiet-title">
      <div className="settings-panel quiet-hours-card">
        <div className="quiet-hours-header">
          <div className="quiet-hours-heading">
            <span className="quiet-hours-icon" aria-hidden="true">
              <Moon size={16} strokeWidth={1.8} />
            </span>
            <div className="quiet-hours-copy">
              <h2 className="quiet-hours-title" id="general-quiet-title">{t("定时免打扰")}</h2>
              <p id="general-quiet-description">{t("桌面通知在时段结束后汇总发送。已批准的操作照常执行。")}</p>
            </div>
          </div>
          <ToggleSwitch
            id="general-quiet-enabled"
            aria-labelledby="general-quiet-title"
            aria-describedby="general-quiet-description"
            checked={enabled}
            disabled={busy}
            onChange={(next) => void save(next ? range : null)}
          />
        </div>
        {enabled ? (
          <div className="quiet-hours-body">
            <div className="quiet-hours-times">
              <div className="quiet-hours-field">
                <label htmlFor="general-quiet-start">{t("开始")}</label>
                <input
                  id="general-quiet-start"
                  className="text-input"
                  type="time"
                  aria-label={t("开始时间")}
                  value={start}
                  disabled={busy}
                  aria-invalid={problem ? true : undefined}
                  aria-describedby={problem ? "general-quiet-error" : undefined}
                  onChange={(event) => setDraft({ start: event.currentTarget.value, end })}
                />
              </div>
              <span className="quiet-hours-separator" aria-hidden="true">→</span>
              <div className="quiet-hours-field">
                <label htmlFor="general-quiet-end">{t("结束")}</label>
                <input
                  id="general-quiet-end"
                  className="text-input"
                  type="time"
                  aria-label={t("结束时间")}
                  value={end}
                  disabled={busy}
                  aria-invalid={problem ? true : undefined}
                  aria-describedby={problem ? "general-quiet-error" : crossesMidnight ? "general-quiet-next-day" : undefined}
                  onChange={(event) => setDraft({ start, end: event.currentTarget.value })}
                />
                {crossesMidnight ? <span className="quiet-hours-next-day" id="general-quiet-next-day">{t("次日")}</span> : null}
              </div>
            </div>
            {problem ? <p className="quiet-hours-error" id="general-quiet-error" role="alert">{problem}</p> : null}
            {dirty ? (
              <div className="quiet-hours-actions">
                <button type="button" className="ghost-button" disabled={busy} onClick={() => setDraft(null)}>
                  {t("取消")}
                </button>
                <button type="button" className="primary-button" disabled={busy || Boolean(problem)} onClick={() => void save({ start, end })}>
                  {t("保存")}
                </button>
              </div>
            ) : null}
          </div>
        ) : null}
      </div>
    </section>
  );
}

function isFallbackRule(rule: RouterRule) {
  return rule.matchKind === "keyword" && rule.matchValue.trim() === "*";
}

export function SettingsView({ section }: { section: SettingsSection }) {
  const { bootstrap, rpc, refresh, toast } = useApp();
  const { canAddDirectory, addingDirectory, addWorkspace, mergeWorkspaces } = useAddWorkspace();
  const workspaces = mergeWorkspaces(bootstrap?.workspaces ?? []);
  const allAgents = bootstrap?.agents ?? [];
  const allGroups = bootstrap?.groups ?? [];
  const activeAgentOptions = activeAgents(allAgents);
  const activeGroupOptions = activeGroups(allGroups);
  const { title, description } = sectionHeaders[section];
  const settings = bootstrap?.settings;
  const {
    defaultAgentId: savedDefaultAgentId,
    defaultGroupId: savedDefaultGroupId,
    routerAgentId: savedRouterAgentId,
    defaultWorkspaceId: savedDefaultWorkspaceId,
    defaultTodoCheckoutMode: savedDefaultTodoCheckoutMode,
  } = settings ?? {};
  const [defaultAgentId, setDefaultAgentId] = useState(savedDefaultAgentId ?? "");
  const [defaultGroupId, setDefaultGroupId] = useState(savedDefaultGroupId ?? "");
  const [routerAgentId, setRouterAgentId] = useState(savedRouterAgentId ?? "");
  const [defaultWorkspaceId, setDefaultWorkspaceId] = useState(savedDefaultWorkspaceId ?? "");
  const [defaultTodoCheckoutMode, setDefaultTodoCheckoutMode] = useState<SessionCheckoutMode>(
    savedDefaultTodoCheckoutMode ?? "worktree",
  );
  const [saving, setSaving] = useState(false);
  const [savingRule, setSavingRule] = useState(false);
  const [editingRuleId, setEditingRuleId] = useState<string | null>();

  const rules = [...(bootstrap?.router?.rules ?? [])].sort((a, b) =>
    Number(isFallbackRule(a)) - Number(isFallbackRule(b)) || a.priority - b.priority);
  const editingRule = rules.find((rule) => rule.id === editingRuleId);

  useEffect(() => {
    setDefaultAgentId(savedDefaultAgentId ?? "");
    setDefaultGroupId(savedDefaultGroupId ?? "");
    setRouterAgentId(savedRouterAgentId ?? "");
    setDefaultWorkspaceId(savedDefaultWorkspaceId ?? "");
    setDefaultTodoCheckoutMode(savedDefaultTodoCheckoutMode ?? "worktree");
  }, [savedDefaultAgentId, savedDefaultGroupId, savedRouterAgentId, savedDefaultWorkspaceId, savedDefaultTodoCheckoutMode]);

  async function saveSettings() {
    setSaving(true);
    try {
      const params: UpdateSettingsParams = {
        defaultAgentId: section === "general" ? defaultAgentId || null : null,
        defaultGroupId: section === "general" ? defaultGroupId || null : null,
        routerAgentId: section === "routing" ? routerAgentId || null : null,
        defaultWorkspaceId: section === "general" ? defaultWorkspaceId || null : null,
        clearDefaultWorkspace: section === "general" && defaultWorkspaceId === "",
        defaultTodoCheckoutMode: section === "general" ? defaultTodoCheckoutMode : null,
        theme: null,
        captureShortcut: null,
        weeklyReview: null,
        chiefReview: null,
      };
      await rpc("settings.update", params);
      await refresh();
      toast(t("设置已保存"), "success");
    } catch {
      // handled by rpc
    } finally {
      setSaving(false);
    }
  }

  async function changeRule(rule: RouterRule, action: "save" | "delete" = "save") {
    if (action === "delete" && !window.confirm(t("删除规则「{0}」？", rule.name))) return;
    setSavingRule(true);
    try {
      if (action === "delete") {
        await rpc<RouterRole>("router.deleteRule", { id: rule.id });
      } else {
        await rpc<RouterRole>("router.saveRule", rule);
      }
      setEditingRuleId(undefined);
      toast(t("设置已保存"), "success");
    } catch {
      // rpc shows the error. Keep any open draft for a retry.
    } finally {
      setSavingRule(false);
    }
  }

  return (
    <>
      <SettingsPage
        title={t(title)}
        subtitle={description ? t(description) : undefined}
      >
        {section === "general" ? (
          <>
            <InterfaceLanguageSetting />
            <section aria-labelledby="general-defaults-title">
              <h2 className="settings-section-title" id="general-defaults-title">{t("默认值")}</h2>
              <div className="settings-panel">
                <div className="setting-choice-row">
                  <div className="setting-copy">
                    <div className="field-label" id="settings-default-agent-label">{t("我的总管（默认助手）")}</div>
                    <p id="settings-default-agent-help">{t("负责对话与默认兜底、收件箱路由、交付前初审。")}</p>
                  </div>
                  <ChoiceSelect
                    aria-labelledby="settings-default-agent-label"
                    aria-describedby="settings-default-agent-help"
                    value={defaultAgentId}
                    options={[
                      ...(defaultAgentId && !activeAgentOptions.some((agent) => agent.id === defaultAgentId)
                        ? [{
                            value: defaultAgentId,
                            label: (() => {
                              const current = allAgents.find((agent) => agent.id === defaultAgentId);
                              return current ? agentOptionLabel(current) : t("当前 Agent 不可用");
                            })(),
                            disabled: true,
                          }]
                        : []),
                      ...activeAgentOptions.map((agent) => ({
                        value: agent.id,
                        label: `${agent.name} · ${agent.title}`,
                        icon: <AgentBadge name={agent.name} color={agent.color} />,
                      })),
                    ]}
                    onChange={setDefaultAgentId}
                  />
                </div>
                <div className="setting-choice-row">
                  <div className="setting-copy">
                    <div className="field-label" id="settings-default-group-label">{t("默认小组")}</div>
                    <p id="settings-default-group-help">{t("全局新建 Todo 时预选。工作区和路由可以指定其他小组。")}</p>
                  </div>
                  <ChoiceSelect
                    aria-labelledby="settings-default-group-label"
                    aria-describedby="settings-default-group-help"
                    value={defaultGroupId}
                    options={[
                      ...(defaultGroupId && !activeGroupOptions.some((group) => group.id === defaultGroupId)
                        ? [{
                            value: defaultGroupId,
                            label: (() => {
                              const current = allGroups.find((group) => group.id === defaultGroupId);
                              return current ? groupOptionLabel(current) : t("当前小组不可用");
                            })(),
                            disabled: true,
                          }]
                        : []),
                      ...activeGroupOptions.map((group) => ({
                        value: group.id,
                        label: group.name,
                        icon: <GroupBadge emoji={group.emoji} />,
                      })),
                    ]}
                    onChange={setDefaultGroupId}
                  />
                </div>
                <div className="setting-choice-row">
                  <div className="setting-copy">
                    <div className="field-label" id="settings-default-workspace-label">{t("默认工作区")}</div>
                    <p id="settings-default-workspace-help">{t("全局新建 Todo 时预选，也用于沿用默认工作区的会话。")}</p>
                  </div>
                  <ChoiceSelect
                    aria-labelledby="settings-default-workspace-label"
                    aria-describedby="settings-default-workspace-help"
                    value={defaultWorkspaceId}
                    disabled={saving || addingDirectory}
                    actions={canAddDirectory ? [{
                      id: "add-directory",
                      label: t("添加执行目录…"),
                      icon: <AddDirectoryIcon />,
                      disabled: saving || addingDirectory,
                      onSelect: () => void addWorkspace((workspace) => setDefaultWorkspaceId(workspace.id)),
                    }] : undefined}
                    options={[
                      { value: "", label: t("临时工作区"), icon: <UnsetIcon /> },
                      ...workspaces.map((workspace) => ({
                        value: workspace.id,
                        label: workspace.name,
                        detail: workspace.path,
                        icon: <WorkspaceBadge name={workspace.name} />,
                      })),
                    ]}
                    onChange={setDefaultWorkspaceId}
                  />
                </div>
                <div className="setting-choice-row">
                  <div className="setting-copy">
                    <div className="field-label" id="settings-default-checkout-label">{t("新建 Todo 默认工作目录模式")}</div>
                    <p id="settings-default-checkout-help">{t("在 Git 仓库中新建 Todo 时默认使用。单条 Todo、项目设置和启动前仍可单独修改。")}</p>
                  </div>
                  <ChoiceSelect
                    aria-labelledby="settings-default-checkout-label"
                    aria-describedby="settings-default-checkout-help"
                    value={defaultTodoCheckoutMode}
                    options={[
                      {
                        value: "worktree",
                        label: t("独立分支"),
                        detail: t("从选定基线切出独立 worktree 与 agenta/* 分支"),
                      },
                      {
                        value: "local",
                        label: t("本地目录"),
                        detail: t("直接在主仓库当前目录修改，不新建 worktree 或分支"),
                      },
                    ]}
                    onChange={(next) => setDefaultTodoCheckoutMode(next as SessionCheckoutMode)}
                  />
                </div>
                <div className="settings-actions settings-form-actions">
                  <button className="primary-button" disabled={saving} onClick={() => void saveSettings()}>
                    {saving ? t("保存中…") : t("保存默认值")}
                  </button>
                </div>
              </div>
            </section>

            <ChiefReviewSetting />
            <QuietHoursSetting />
            <StorageSettings />
          </>
        ) : null}

        {section === "routing" ? (
          <>
            {settings?.inputCommands ? <TodoCommandsSettings commands={settings.inputCommands} /> : null}
            <section aria-labelledby="settings-router-title">
              <h2 className="settings-section-title" id="settings-router-title">{t("路由 Agent")}</h2>
              <div className="settings-panel">
                <div className="setting-choice-row">
                  <div className="setting-copy">
                    <div className="field-label">{t("执行 Agent")}</div>
                    <p>{t("默认由「我的总管（默认助手）」负责自动路由，需要时可在这里单独指定。")}</p>
                  </div>
                  <ChoiceSelect
                    aria-label={t("路由 Agent")}
                    value={routerAgentId}
                    options={[
                      ...(routerAgentId && !activeAgentOptions.some((agent) => agent.id === routerAgentId)
                        ? [{
                            value: routerAgentId,
                            label: (() => {
                              const current = allAgents.find((agent) => agent.id === routerAgentId);
                              return current ? agentOptionLabel(current) : t("当前 Agent 不可用");
                            })(),
                            disabled: true,
                          }]
                        : []),
                      ...activeAgentOptions.map((agent) => ({
                        value: agent.id,
                        label: agent.name,
                        icon: <AgentBadge name={agent.name} color={agent.color} />,
                      })),
                    ]}
                    onChange={setRouterAgentId}
                  />
                </div>
                <div className="settings-actions settings-form-actions">
                  <button className="primary-button" disabled={saving} onClick={() => void saveSettings()}>
                    {saving ? t("保存中…") : t("保存路由 Agent")}
                  </button>
                </div>
              </div>
            </section>
            <section aria-labelledby="settings-routing-rules-title">
              <div className="settings-section-heading">
                <h2 className="settings-section-title" id="settings-routing-rules-title">{t("匹配规则")}</h2>
                <button className="primary-button" type="button" disabled={savingRule} onClick={() => setEditingRuleId(null)}>
                  {t("新建规则")}
                </button>
              </div>
              <div className="settings-panel">
                {rules.map((rule) => (
                  <SettingsDisclosure
                    key={rule.id}
                    label={
                      <span className="settings-row-info">
                        <strong>{rule.name}</strong>
                        <span className="settings-row-meta">{(() => {
                          const group = allGroups.find((entry) => entry.id === rule.groupId);
                          return group ? groupOptionLabel(group) : rule.groupId ? t("已删除的小组") : "";
                        })()}</span>
                      </span>
                    }
                    summary={<SettingsStatus tone={rule.enabled ? "ok" : "off"}>{t(rule.enabled ? "已启用" : "未启用")}</SettingsStatus>}
                  >
                    <dl className="settings-data">
                      <dt>{t("匹配")}</dt>
                      <dd>{formatRuleMatch(rule, bootstrap?.workspaces ?? [])}</dd>
                      <dt>{t("优先级")}</dt>
                      <dd>{rule.priority}</dd>
                    </dl>
                    <div className="settings-actions">
                      <button className="ghost-button" type="button" disabled={savingRule} onClick={() => setEditingRuleId(rule.id)}>
                        {t("编辑")}
                      </button>
                      <button className="ghost-button" type="button" disabled={savingRule}
                        onClick={() => void changeRule({ ...rule, enabled: !rule.enabled })}>
                        {t(rule.enabled ? "暂停规则" : "启用规则")}
                      </button>
                      <button className="ghost-button danger" type="button" disabled={savingRule} onClick={() => void changeRule(rule, "delete")}>
                        {t("删除")}
                      </button>
                    </div>
                  </SettingsDisclosure>
                ))}
                {!rules.length ? <p className="settings-empty">{t("还没有路由规则")}</p> : null}
              </div>
              {bootstrap && (editingRuleId === null || editingRule) ? (
                <RouterRuleEditor
                  key={editingRuleId}
                  rule={editingRule}
                  groups={bootstrap.groups}
                  workspaces={bootstrap.workspaces}
                  saving={savingRule}
                  onSave={(rule) => void changeRule(rule)}
                  onClose={() => { if (!savingRule) setEditingRuleId(undefined); }}
                />
              ) : null}
            </section>
          </>
        ) : null}

        {section === "sources" ? (
          <div className="settings-panel">
            {bootstrap?.sources.map((source) => (
              <SettingsDisclosure
                key={source.id}
                label={
                  <span className="settings-row-info">
                    <strong>{source.name}</strong>
                    <span className="settings-row-meta">{t(sourceKindLabel[source.kind])}</span>
                  </span>
                }
                summary={
                  <SettingsStatus tone={source.running ? "ok" : source.enabled ? "warn" : "off"}>
                    {t(source.running ? "运行中" : source.enabled ? "已配置" : "未启用")}
                  </SettingsStatus>
                }
              >
                <div className="settings-detail-text">{source.detail}</div>
                <div className="settings-row-meta">
                  {t("{0} 条事件", source.eventCount)}
                  {source.lastEventAt
                    ? t(" · 最近 {0}", new Date(source.lastEventAt).toLocaleString(interfaceLanguage()))
                    : t(" · 还没有事件")}
                </div>
              </SettingsDisclosure>
            ))}
            {!bootstrap?.sources.length ? (
              <p className="settings-empty">{t("还没有来源。给 Agent 绑定飞书 Bot，或添加一个 GitHub 仓库。")}</p>
            ) : null}
          </div>
        ) : null}
      </SettingsPage>
    </>
  );
}
