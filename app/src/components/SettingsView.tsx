import { t } from "../lib/i18n";
import { useEffect, useState } from "react";
import type {
  Bootstrap,
  RouterRole,
  RouterRule,
  UpdateSettingsParams,
} from "../protocol";
import { useApp } from "../state";
import { runtimeLabel, sourceKindLabel } from "../lib/format";
import { interfaceLanguage } from "../lib/preferences";
import { useAddWorkspace } from "../lib/useAddWorkspace";
import { AddDirectoryIcon, AgentBadge, GroupBadge, UnsetIcon, WorkspaceBadge } from "./choiceIcons";
import { ChoiceSelect } from "./ChoiceControls";
import { Modal } from "./ui";
import { InterfaceLanguageSetting } from "./InterfaceSettings";
import { formatRuleMatch, RouterRuleEditor } from "./RouterRuleEditor";
import { SettingsDisclosure, SettingsPage, SettingsStatus } from "./SettingsPage";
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

function WeeklyReviewSetting() {
  const { bootstrap, rpc, refresh, toast } = useApp();
  const enabled = bootstrap?.settings.weeklyReview ?? false;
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
        weeklyReview: next,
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

  return (
    <section aria-labelledby="general-weekly-title">
      <h2 className="settings-section-title" id="general-weekly-title">{t("每周回顾")}</h2>
      <div className="settings-panel">
        <div className="setting-choice-row">
          <div className="setting-copy">
            <div className="field-label">{t("周一早上自动回顾")}</div>
            <p>{t("每周一 9 点，Agenta 会把上一周完成、阻塞、合并的 PR 和外发情况整理成一个 Todo，自己开一段对话写下结论。")}</p>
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
  const { bootstrap, rpc, refresh, toast } = useApp();
  const saved = bootstrap?.settings.quietHours ?? null;
  const [enabled, setEnabled] = useState(Boolean(saved));
  const [start, setStart] = useState(saved?.start ?? "22:00");
  const [end, setEnd] = useState(saved?.end ?? "08:00");
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    setEnabled(Boolean(saved));
    setStart(saved?.start ?? "22:00");
    setEnd(saved?.end ?? "08:00");
  }, [saved?.start, saved?.end]);

  async function save() {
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
        quietHours: enabled ? { start, end } : null,
        clearQuietHours: !enabled,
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

  return (
    <section aria-labelledby="general-quiet-title">
      <h2 className="settings-section-title" id="general-quiet-title">{t("免打扰")}</h2>
      <div className="settings-panel">
        <div className="setting-choice-row">
          <div className="setting-copy">
            <div className="field-label">{t("安静时段")}</div>
            <p>{t("这段时间里的桌面通知先攒着，到点合成一条摘要；飞书回复这类你刚批准的动作不受影响。")}</p>
          </div>
          <label className="settings-toggle">
            <input
              type="checkbox"
              checked={enabled}
              onChange={(event) => setEnabled(event.target.checked)}
            />
            <span>{enabled ? t("已开启") : t("已关闭")}</span>
          </label>
        </div>
        <div className="setting-choice-row">
          <div className="setting-copy">
            <div className="field-label">{t("从")}</div>
          </div>
          <div className="quiet-hours-times">
            <input
              className="text-input"
              type="time"
              value={start}
              disabled={!enabled}
              onChange={(event) => setStart(event.target.value)}
            />
            <span>{t("到")}</span>
            <input
              className="text-input"
              type="time"
              value={end}
              disabled={!enabled}
              onChange={(event) => setEnd(event.target.value)}
            />
          </div>
        </div>
        <div className="settings-actions settings-form-actions">
          <button className="primary-button" disabled={saving} onClick={() => void save()}>
            {saving ? t("保存中…") : t("保存免打扰")}
          </button>
        </div>
      </div>
    </section>
  );
}

function runtimeReady(runtime: Bootstrap["runtimes"][number]) {
  return runtime.available && runtime.adapterReady && (runtime.loggedIn || runtime.kind === "fake");
}

function isFallbackRule(rule: RouterRule) {
  return rule.matchKind === "keyword" && rule.matchValue.trim() === "*";
}

function RuntimeSettings({ runtimes, detecting, onDetect }: {
  runtimes: Bootstrap["runtimes"];
  detecting: boolean;
  onDetect: () => void;
}) {
  return (
    <section aria-labelledby="settings-runtime-title">
      <div className="settings-section-heading">
        <h2 className="settings-section-title" id="settings-runtime-title">{t("运行时")}</h2>
        <button className="ghost-button" type="button" disabled={detecting} onClick={onDetect}>
          {detecting ? t("检测中…") : t("重新检测运行时")}
        </button>
      </div>
      <div className="settings-panel">
        {runtimes.length === 0 ? <p className="settings-empty">{t("暂无运行时信息")}</p> : null}
        {runtimes.map((runtime) => {
          const status = !runtime.available ? "未安装"
            : !runtime.adapterReady ? "待接入"
              : runtime.kind === "fake" ? "可用"
                : runtime.loggedIn ? "已登录" : "未登录";
          const version = runtime.version?.replace(/^codex-cli\s+/, "");
          return (
            <SettingsDisclosure
              key={runtime.kind}
              label={
                <span className="settings-row-info">
                  <strong>{runtimeLabel[runtime.kind]}</strong>
                  <span className="settings-row-meta">
                    {version ? `${version.startsWith("v") ? "" : "v"}${version} · ` : ""}
                    {t("{0} 个模型", runtime.models.length)}
                  </span>
                </span>
              }
              summary={<SettingsStatus tone={!runtime.available ? "off" : runtimeReady(runtime) ? "ok" : "warn"}>{t(status)}</SettingsStatus>}
            >
              <div className="settings-detail-text">{runtime.detail}</div>
              {runtime.path ? (
                <dl className="settings-data">
                  <dt>{t("路径")}</dt>
                  <dd><code>{runtime.path}</code></dd>
                </dl>
              ) : null}
            </SettingsDisclosure>
          );
        })}
      </div>
    </section>
  );
}

export function SettingsView({ section }: { section: SettingsSection }) {
  const { bootstrap, rpc, refresh, toast } = useApp();
  const { canAddDirectory, addingDirectory, addWorkspace, mergeWorkspaces } = useAddWorkspace();
  const workspaces = mergeWorkspaces(bootstrap?.workspaces ?? []);
  const { title, description } = sectionHeaders[section];
  const settings = bootstrap?.settings;
  const {
    defaultAgentId: savedDefaultAgentId,
    defaultGroupId: savedDefaultGroupId,
    routerAgentId: savedRouterAgentId,
    defaultWorkspaceId: savedDefaultWorkspaceId,
  } = settings ?? {};
  const [defaultAgentId, setDefaultAgentId] = useState(savedDefaultAgentId ?? "");
  const [defaultGroupId, setDefaultGroupId] = useState(savedDefaultGroupId ?? "");
  const [routerAgentId, setRouterAgentId] = useState(savedRouterAgentId ?? "");
  const [defaultWorkspaceId, setDefaultWorkspaceId] = useState(savedDefaultWorkspaceId ?? "");
  const [saving, setSaving] = useState(false);
  const [savingRule, setSavingRule] = useState(false);
  const [editingRuleId, setEditingRuleId] = useState<string | null>();
  const [detecting, setDetecting] = useState(false);
  const [confirmReset, setConfirmReset] = useState(false);

  const rules = [...(bootstrap?.router?.rules ?? [])].sort((a, b) =>
    Number(isFallbackRule(a)) - Number(isFallbackRule(b)) || a.priority - b.priority);
  const editingRule = rules.find((rule) => rule.id === editingRuleId);

  useEffect(() => {
    setDefaultAgentId(savedDefaultAgentId ?? "");
    setDefaultGroupId(savedDefaultGroupId ?? "");
    setRouterAgentId(savedRouterAgentId ?? "");
    setDefaultWorkspaceId(savedDefaultWorkspaceId ?? "");
  }, [savedDefaultAgentId, savedDefaultGroupId, savedRouterAgentId, savedDefaultWorkspaceId]);

  async function saveSettings() {
    setSaving(true);
    try {
      const params: UpdateSettingsParams = {
        defaultAgentId: section === "general" ? defaultAgentId || null : null,
        defaultGroupId: section === "general" ? defaultGroupId || null : null,
        routerAgentId: section === "routing" ? routerAgentId || null : null,
        defaultWorkspaceId: section === "general" ? defaultWorkspaceId || null : null,
        clearDefaultWorkspace: section === "general" && defaultWorkspaceId === "",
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

  async function detectRuntimes() {
    setDetecting(true);
    try {
      const runtimes = await rpc<Bootstrap["runtimes"]>("app.detectRuntimes", {});
      toast(t("检测完成：{0} 个可用", runtimes.filter(runtimeReady).length), "success");
      await refresh();
    } catch {
      // handled by rpc
    } finally {
      setDetecting(false);
    }
  }

  async function seedDemo() {
    try {
      await rpc("app.seedDemo", {});
      await refresh();
      toast(t("演示数据已载入"), "success");
    } catch {
      // handled by rpc
    }
  }

  async function reset() {
    try {
      await rpc("app.reset", { confirm: true });
      setConfirmReset(false);
      await refresh();
      toast(t("本地数据已重置"), "success");
    } catch {
      // handled by rpc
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
                    <p id="settings-default-agent-help">{t("负责对话与默认兜底、收件箱路由、交付前初审和周回顾。")}</p>
                  </div>
                  <ChoiceSelect
                    aria-labelledby="settings-default-agent-label"
                    aria-describedby="settings-default-agent-help"
                    value={defaultAgentId}
                    options={(bootstrap?.agents ?? []).map((agent) => ({
                      value: agent.id,
                      label: `${agent.name} · ${agent.title}`,
                      icon: <AgentBadge name={agent.name} color={agent.color} />,
                    }))}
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
                    options={(bootstrap?.groups ?? []).map((group) => ({
                      value: group.id,
                      label: group.name,
                      icon: <GroupBadge emoji={group.emoji} />,
                    }))}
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
                <div className="settings-actions settings-form-actions">
                  <button className="primary-button" disabled={saving} onClick={() => void saveSettings()}>
                    {saving ? t("保存中…") : t("保存默认值")}
                  </button>
                </div>
              </div>
            </section>

            <ChiefReviewSetting />
            <WeeklyReviewSetting />
            <QuietHoursSetting />
            <RuntimeSettings runtimes={bootstrap?.runtimes ?? []} detecting={detecting} onDetect={() => void detectRuntimes()} />
            <div className="settings-panel">
              <SettingsDisclosure label={<strong>{t(window.agenta?.remoteId ? "远端数据" : "本地数据")}</strong>} summary={bootstrap?.appVersion}>
                <dl className="settings-data">
                  <dt>{t("数据目录")}</dt>
                  <dd className="settings-data-path">
                    <code>{bootstrap?.home}</code>
                    {window.agenta?.openPath && (
                      <button className="ghost-button" onClick={() => bootstrap && window.agenta?.openPath?.(bootstrap.home)}>
                        {t("打开")}
                      </button>
                    )}
                  </dd>
                  <dt>{t("版本")}</dt>
                  <dd>{bootstrap?.appVersion}</dd>
                  <dt>{t("连接")}</dt>
                  <dd>{window.agenta?.remoteId ? "agentad · SSH" : "agentad · 127.0.0.1"}</dd>
                </dl>
                <div className="settings-actions">
                  <button className="ghost-button" onClick={() => void seedDemo()}>{t("载入演示数据")}</button>
                  <button className="ghost-button danger" onClick={() => setConfirmReset(true)}>
                    {t("重置本地数据…")}
                  </button>
                </div>
              </SettingsDisclosure>
            </div>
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
                    options={(bootstrap?.agents ?? []).map((agent) => ({
                      value: agent.id,
                      label: agent.name,
                      icon: <AgentBadge name={agent.name} color={agent.color} />,
                    }))}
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
                        <span className="settings-row-meta">{bootstrap?.groups.find((group) => group.id === rule.groupId)?.name ?? rule.groupId}</span>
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

      {section === "general" && confirmReset ? (
        <Modal
          title={t("重置本地数据")}
          onClose={() => setConfirmReset(false)}
          footer={
            <>
              <button className="ghost-button" onClick={() => setConfirmReset(false)}>
                {t("取消")}
              </button>
              <button className="primary-button" onClick={() => void reset()}>
                {t("确认重置")}
              </button>
            </>
          }
        >
          <div style={{ lineHeight: 1.65 }}>
            {t("会清空 Agent、小组、Todo、会话和收件箱，并重新进入 onboarding。worktree 目录不会自动删除。")}
          </div>
        </Modal>
      ) : null}
    </>
  );
}
