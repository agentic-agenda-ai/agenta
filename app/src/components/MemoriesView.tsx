import { useMemo, useRef, useState } from "react";
import type { Memory, MemoryScope, UpdateMemoryParams } from "../protocol";
import { useApp } from "../state";
import { t } from "../lib/i18n";
import { ToggleSwitch } from "./ChoiceControls";
import { MemoryCard, MemoryComposer, memoryScopeKey, type MemoryScopeOption } from "./MemoryEditor";
import { SettingsPage } from "./SettingsPage";

type FilterScope = "global" | "agent" | "group";

function sortLatest(list: readonly Memory[]): Memory[] {
  return [...list].sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
}

export function MemoriesView() {
  const { bootstrap, connection, rpc, refresh, toast } = useApp();
  const agents = bootstrap?.agents ?? [];
  const groups = bootstrap?.groups ?? [];
  const memories = bootstrap?.memories ?? [];

  const [tab, setTab] = useState<FilterScope>("global");
  const [selectedAgentId, setSelectedAgentId] = useState<string>("");
  const [selectedGroupId, setSelectedGroupId] = useState<string>("");
  const [search, setSearch] = useState("");
  const [draftText, setDraftText] = useState("");
  const [composerScopeKey, setComposerScopeKey] = useState("global:global");
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string>();
  const mutating = useRef(false);
  const offline = connection !== "online";

  const activeAgent = agents.find((entry) => entry.id === selectedAgentId) ?? agents[0];
  const activeGroup = groups.find((entry) => entry.id === selectedGroupId) ?? groups[0];

  const allScopeOptions = useMemo<MemoryScopeOption[]>(() => [
    { key: "global:global", scope: "global", scopeId: "global", label: t("全局公共"), shortLabel: t("全局公共") },
    ...agents.map((agent) => ({
      key: memoryScopeKey("agent", agent.id),
      scope: "agent" as const,
      scopeId: agent.id,
      label: t("Agent 个人 · {0}", agent.name),
      shortLabel: t("Agent · {0}", agent.name),
    })),
    ...groups.map((group) => ({
      key: memoryScopeKey("group", group.id),
      scope: "group" as const,
      scopeId: group.id,
      label: t("小组共享 · {0}", group.name),
      shortLabel: t("小组 · {0}", group.name),
    })),
  ], [agents, groups]);

  const composerOptions = useMemo<MemoryScopeOption[]>(() => {
    const options: MemoryScopeOption[] = [
      { key: "global:global", scope: "global", scopeId: "global", label: t("全局公共") },
    ];
    if (activeAgent) {
      options.push({
        key: memoryScopeKey("agent", activeAgent.id),
        scope: "agent",
        scopeId: activeAgent.id,
        label: t("Agent 个人 · {0}", activeAgent.name),
      });
    }
    if (activeGroup) {
      options.push({
        key: memoryScopeKey("group", activeGroup.id),
        scope: "group",
        scopeId: activeGroup.id,
        label: t("小组共享 · {0}", activeGroup.name),
      });
    }
    return options;
  }, [activeAgent, activeGroup]);

  const activeComposerOption =
    composerOptions.find((option) => option.key === composerScopeKey) ?? composerOptions[0];

  function selectTab(next: FilterScope) {
    setTab(next);
    if (next === "global") setComposerScopeKey("global:global");
    else if (next === "agent" && activeAgent) setComposerScopeKey(memoryScopeKey("agent", activeAgent.id));
    else if (next === "group" && activeGroup) setComposerScopeKey(memoryScopeKey("group", activeGroup.id));
  }

  const normalizedQuery = search.trim().toLocaleLowerCase();
  const visibleMemories = useMemo(() => {
    const scoped = memories.filter((entry) => {
      if (tab === "global") return entry.scope === "global";
      if (tab === "agent") return Boolean(activeAgent && entry.scope === "agent" && entry.scopeId === activeAgent.id);
      return Boolean(activeGroup && entry.scope === "group" && entry.scopeId === activeGroup.id);
    });
    const filtered = normalizedQuery
      ? scoped.filter((entry) => entry.content.toLocaleLowerCase().includes(normalizedQuery))
      : scoped;
    return sortLatest(filtered);
  }, [activeAgent, activeGroup, memories, normalizedQuery, tab]);

  const globalCount = memories.filter((entry) => entry.scope === "global").length;
  const inheritingCount = agents.filter((agent) => agent.inheritGlobalMemory !== false).length;

  async function addMemory() {
    if (!draftText.trim() || mutating.current || offline || !activeComposerOption) return;
    mutating.current = true;
    setBusy(true);
    setFailure(undefined);
    try {
      await rpc("memory.add", {
        scope: activeComposerOption.scope,
        scopeId: activeComposerOption.scopeId,
        content: draftText.trim(),
      });
      setDraftText("");
      toast(t("已记下"), "success");
    } catch (error) {
      setFailure(error instanceof Error ? t(error.message) : t("保存失败"));
    } finally {
      mutating.current = false;
      setBusy(false);
    }
  }

  async function updateMemory(
    memory: Memory,
    nextContent: string,
    nextTarget?: { scope: MemoryScope; scopeId: string },
  ) {
    if (mutating.current || offline) return;
    mutating.current = true;
    setBusy(true);
    setFailure(undefined);
    try {
      const params: UpdateMemoryParams = {
        id: memory.id,
        content: nextContent,
        ...(nextTarget ? { scope: nextTarget.scope, scopeId: nextTarget.scopeId } : {}),
      };
      await rpc("memory.update", params);
      toast(t("已更新记忆"), "success");
    } catch (error) {
      setFailure(error instanceof Error ? t(error.message) : t("保存失败"));
      throw error;
    } finally {
      mutating.current = false;
      setBusy(false);
    }
  }

  async function removeMemory(memory: Memory) {
    if (mutating.current || offline || !window.confirm(t("删除这条记忆？"))) return;
    mutating.current = true;
    setBusy(true);
    setFailure(undefined);
    try {
      await rpc("memory.delete", { id: memory.id });
    } catch (error) {
      setFailure(error instanceof Error ? t(error.message) : t("删除失败"));
    } finally {
      mutating.current = false;
      setBusy(false);
    }
  }

  async function toggleAgentGlobalInheritance(agentId: string, next: boolean) {
    if (mutating.current || offline) return;
    mutating.current = true;
    setBusy(true);
    setFailure(undefined);
    try {
      await rpc("agent.update", { agentId, inheritGlobalMemory: next });
      await refresh();
      toast(t(next ? "已开启继承全局公共记忆" : "已关闭继承全局公共记忆"), "success");
    } catch (error) {
      setFailure(error instanceof Error ? t(error.message) : t("保存失败"));
    } finally {
      mutating.current = false;
      setBusy(false);
    }
  }

  return (
    <SettingsPage
      title={t("记忆")}
      subtitle={t("集中管理全局公共记忆、Agent 个人记忆与小组共享记忆；支持 Markdown 排版与跨层级迁移。")}
    >
      <div className="memories-page-controls">
        <div className="memories-page-tabs">
          <div className="memories-scope-strip" role="tablist" aria-label={t("记忆作用域")}>
            <button
              type="button"
              role="tab"
              className={`choice-pill${tab === "global" ? " active" : ""}`}
              aria-selected={tab === "global"}
              onClick={() => selectTab("global")}
            >
              {t("全局公共")} · {globalCount}
            </button>
            <button
              type="button"
              role="tab"
              className={`choice-pill${tab === "agent" ? " active" : ""}`}
              aria-selected={tab === "agent"}
              disabled={agents.length === 0}
              onClick={() => selectTab("agent")}
            >
              {t("Agent 个人")}
            </button>
            <button
              type="button"
              role="tab"
              className={`choice-pill${tab === "group" ? " active" : ""}`}
              aria-selected={tab === "group"}
              disabled={groups.length === 0}
              onClick={() => selectTab("group")}
            >
              {t("小组共享")}
            </button>
          </div>
          <input
            type="search"
            className="memories-search-input"
            aria-label={t("筛选记忆")}
            placeholder={t("按关键词筛选当前列表…")}
            value={search}
            onChange={(event) => setSearch(event.currentTarget.value)}
          />
        </div>

        {tab === "global" && agents.length > 0 ? (
          <div className="memories-target-bar">
            <span className="settings-row-meta">
              {t("默认向所有开启继承的 Agent 注入与检索 · 当前已对 {0}/{1} 个 Agent 生效（可在「Agent 库」或上方切换 Agent 单独控制）", String(inheritingCount), String(agents.length))}
            </span>
          </div>
        ) : null}

        {tab === "agent" && activeAgent ? (
          <div className="memories-target-bar">
            <label className="memories-target-select">
              <span>{t("选择 Agent")}</span>
              <select
                aria-label={t("选择 Agent")}
                value={activeAgent.id}
                onChange={(event) => {
                  const nextId = event.currentTarget.value;
                  setSelectedAgentId(nextId);
                  setComposerScopeKey(memoryScopeKey("agent", nextId));
                }}
              >
                {agents.map((agent) => (
                  <option key={agent.id} value={agent.id}>{agent.name}</option>
                ))}
              </select>
            </label>
            <label className="skill-row" style={{ gap: 12 }}>
              <span className="skill-row-text">
                <span>{t("继承全局公共记忆")}</span>
                <span className="skill-note">{t("关闭后该 Agent 仅加载自身个人、小组与 Todo 记忆。")}</span>
              </span>
              <ToggleSwitch
                checked={activeAgent.inheritGlobalMemory !== false}
                disabled={busy || offline}
                onChange={(next) => void toggleAgentGlobalInheritance(activeAgent.id, next)}
              />
            </label>
          </div>
        ) : null}

        {tab === "group" && activeGroup ? (
          <div className="memories-target-bar">
            <label className="memories-target-select">
              <span>{t("选择小组")}</span>
              <select
                aria-label={t("选择小组")}
                value={activeGroup.id}
                onChange={(event) => {
                  const nextId = event.currentTarget.value;
                  setSelectedGroupId(nextId);
                  setComposerScopeKey(memoryScopeKey("group", nextId));
                }}
              >
                {groups.map((group) => (
                  <option key={group.id} value={group.id}>{group.name}</option>
                ))}
              </select>
            </label>
            <span className="settings-row-meta">{t("同组所有成员启动与 recall 时可见")}</span>
          </div>
        ) : null}
      </div>

      <MemoryComposer
        value={draftText}
        scopeOptions={composerOptions}
        selectedKey={activeComposerOption.key}
        onSelectScope={setComposerScopeKey}
        onChange={setDraftText}
        onSubmit={addMemory}
        offline={offline}
        busy={busy}
        lengthErrorId="settings-memory-length"
        placeholder={
          activeComposerOption.scope === "global"
            ? t("记给所有继承全局记忆的 Agent 共享的基础设施、路径或长期约定（支持 Markdown）")
            : activeComposerOption.scope === "agent"
              ? t("记给「{0}」的个人偏好或跨任务规则（支持 Markdown）", activeAgent?.name ?? "")
              : t("记给「{0}」小组成员共享的工作规范与结论（支持 Markdown）", activeGroup?.name ?? "")
        }
      />

      {failure ? <p className="todo-inline-error" role="alert">{failure}</p> : null}

      <div className="memory-cards">
        {visibleMemories.length === 0 ? (
          <div className="settings-panel">
            <p className="settings-empty">
              {normalizedQuery
                ? t("没有匹配的记忆条目。")
                : tab === "global"
                  ? t("还没有全局公共记忆。诸如公共集群地址、仓库规范、公共目录等信息适合记在这里。")
                  : tab === "agent"
                    ? t("该 Agent 还没有个人记忆。")
                    : t("该小组还没有共享记忆。")}
            </p>
          </div>
        ) : (
          visibleMemories.map((memory) => {
            const session = memory.sourceSessionId
              ? bootstrap?.sessions.find((entry) => entry.id === memory.sourceSessionId)
              : undefined;
            const sourceAgent = session ? agents.find((entry) => entry.id === session.agentId) : undefined;
            return (
              <MemoryCard
                key={memory.id}
                memory={memory}
                sourceSession={session}
                sourceAgent={sourceAgent}
                scopeOptions={allScopeOptions}
                canEdit={true}
                canDelete={true}
                busy={busy}
                offline={offline}
                toast={toast}
                onUpdate={updateMemory}
                onDelete={removeMemory}
              />
            );
          })
        )}
      </div>
    </SettingsPage>
  );
}
