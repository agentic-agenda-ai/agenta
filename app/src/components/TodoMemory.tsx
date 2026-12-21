import { PlusIcon, SlidersHorizontal } from "lucide-react";
import { useMemo, useRef, useState } from "react";
import type { Memory, MemoryScope, Session, Todo, UpdateMemoryParams } from "../protocol";
import { useApp } from "../state";
import { useConversationDraft } from "../lib/conversation-drafts";
import { t } from "../lib/i18n";
import { agentNameForId, agentOptionLabel, groupNameForId, groupOptionLabel, latestSessionGroupSnapshot, sessionAgentState } from "../lib/entityLifecycle";
import { MemoryCard, MemoryComposer, memoryScopeKey, type MemoryScopeOption } from "./MemoryEditor";

type InheritedFilter = "all" | "agent" | "group" | "global";

function sortLatest(list: readonly Memory[]): Memory[] {
  return [...list].sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
}

/**
 * Durable conclusions across Todo, Agent, Group, and Global scopes.
 * Maintained by the user here; Agents read them in initial session context and via `recall`.
 */
export function TodoMemory({ todo, onOpenSession, onManageMemories }: {
  todo: Todo;
  onOpenSession: (session: Session, focusId: string) => void;
  onManageMemories?: () => void;
}) {
  const { bootstrap, connection, rpc, refresh, toast } = useApp();
  const { draft, setDraft, clearDraft, ready, error } = useConversationDraft(`todo-memory:${todo.id}`);
  const changing = useRef(false);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string>();
  const [composerOpen, setComposerOpen] = useState(false);
  const [targetScopeKey, setTargetScopeKey] = useState<string>(memoryScopeKey("todo", todo.id));
  const [expandedIds, setExpandedIds] = useState<ReadonlySet<string>>(() => new Set());
  const [inheritedFilter, setInheritedFilter] = useState<InheritedFilter>("all");

  const allMemories = bootstrap?.memories ?? [];
  const memories = useMemo(
    () => sortLatest(allMemories.filter((memory) => memory.scope === "todo" && memory.scopeId === todo.id)),
    [allMemories, todo.id],
  );
  const allAgents = bootstrap?.agents ?? [];
  const allGroups = bootstrap?.groups ?? [];
  const group = allGroups.find((entry) => entry.id === todo.groupId);
  const groupLabel = group
    ? groupOptionLabel(group)
    : groupNameForId(todo.groupId, allGroups, todo.groupId
      ? latestSessionGroupSnapshot(todo.groupId, bootstrap?.sessions ?? []) : undefined);
  const groupMemories = useMemo(
    () => (todo.groupId
      ? sortLatest(allMemories.filter((memory) => memory.scope === "group" && memory.scopeId === todo.groupId))
      : []),
    [allMemories, todo.groupId],
  );
  const latestSession = (bootstrap?.sessions ?? [])
    .filter((session) => session.todoId === todo.id && session.status !== "archived")
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))[0];
  const projectDefaultAgentId = todo.projectId
    ? bootstrap?.projects?.find((project) => project.id === todo.projectId)?.defaultAgentId
    : undefined;
  const effectiveAgentId =
    latestSession?.agentId ??
    todo.assigneeAgentId ??
    group?.leadAgentId ??
    projectDefaultAgentId ??
    bootstrap?.settings.defaultAgentId;
  const agent = effectiveAgentId
    ? allAgents.find((entry) => entry.id === effectiveAgentId)
    : undefined;
  const agentLabel = agent
    ? agentOptionLabel(agent)
    : effectiveAgentId
      ? (latestSession?.agentId === effectiveAgentId
        ? sessionAgentState(latestSession, allAgents).label
        : agentNameForId(effectiveAgentId, allAgents))
      : undefined;
  const agentMemories = useMemo(
    () => (effectiveAgentId
      ? sortLatest(allMemories.filter((memory) => memory.scope === "agent" && memory.scopeId === effectiveAgentId))
      : []),
    [allMemories, effectiveAgentId],
  );
  const globalMemories = useMemo(
    () => sortLatest(allMemories.filter((memory) => memory.scope === "global")),
    [allMemories],
  );

  const scopeOptions = useMemo<MemoryScopeOption[]>(() => {
    const list: MemoryScopeOption[] = [
      { key: memoryScopeKey("todo", todo.id), scope: "todo", scopeId: todo.id, label: t("本 Todo") },
      { key: "global:global", scope: "global", scopeId: "global", label: t("全局公共") },
    ];
    if (agent) {
      list.push({
        key: memoryScopeKey("agent", agent.id),
        scope: "agent",
        scopeId: agent.id,
        label: t("Agent 个人 · {0}", agentLabel ?? agent.name),
      });
    }
    if (group) {
      list.push({
        key: memoryScopeKey("group", group.id),
        scope: "group",
        scopeId: group.id,
        label: t("小组共享 · {0}", groupLabel ?? group.name),
      });
    }
    return list;
  }, [agent, agentLabel, group, groupLabel, todo.id]);

  const activeTarget = scopeOptions.find((option) => option.key === targetScopeKey) ?? scopeOptions[0];
  const activeScope = activeTarget.scope;
  const closed = todo.status === "done" || todo.status === "archived";
  const offline = connection !== "online";
  const inheritsGlobal = agent ? agent.inheritGlobalMemory !== false : true;
  const hasDraft = Boolean(draft.text.trim());
  const showComposer = !closed && (composerOpen || hasDraft);

  const effectiveCount =
    memories.length +
    agentMemories.length +
    groupMemories.length +
    (inheritsGlobal ? globalMemories.length : 0);

  const inheritedEntries = useMemo(() => {
    const list: { memory: Memory; scopeBadge: string; inactiveBadge?: string }[] = [];
    if (agentMemories.length) {
      for (const memory of agentMemories) {
        list.push({ memory, scopeBadge: t("Agent · {0}", agentLabel ?? t("已删除的 Agent")) });
      }
    }
    if (groupMemories.length) {
      for (const memory of groupMemories) {
        list.push({ memory, scopeBadge: t("小组 · {0}", groupLabel ?? t("已删除的小组")) });
      }
    }
    for (const memory of globalMemories) {
      list.push({
        memory,
        scopeBadge: t("全局公共"),
        inactiveBadge: agent && !inheritsGlobal ? t("未继承") : undefined,
      });
    }
    return list;
  }, [agent, agentLabel, agentMemories, globalMemories, group, groupLabel, groupMemories, inheritsGlobal]);

  const inheritedLayerTabs = useMemo(() => {
    const layers: { id: Exclude<InheritedFilter, "all">; label: string; count: number }[] = [];
    if (agentMemories.length > 0) layers.push({ id: "agent", label: t("Agent 个人"), count: agentMemories.length });
    if (groupMemories.length > 0) layers.push({ id: "group", label: t("小组共享"), count: groupMemories.length });
    if (globalMemories.length > 0) layers.push({ id: "global", label: t("全局公共"), count: globalMemories.length });
    return layers;
  }, [agentMemories.length, globalMemories.length, groupMemories.length]);

  const activeInheritedFilter: InheritedFilter =
    inheritedFilter === "all" || inheritedLayerTabs.some((layer) => layer.id === inheritedFilter)
      ? inheritedFilter
      : "all";

  const visibleInheritedEntries = useMemo(() => {
    if (activeInheritedFilter === "all") return inheritedEntries;
    return inheritedEntries.filter((entry) => entry.memory.scope === activeInheritedFilter);
  }, [activeInheritedFilter, inheritedEntries]);

  const allInheritedExpanded =
    visibleInheritedEntries.length > 0 &&
    visibleInheritedEntries.every((entry) => expandedIds.has(entry.memory.id));

  function toggleExpand(id: string) {
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function toggleAllInherited() {
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (allInheritedExpanded) {
        for (const entry of visibleInheritedEntries) next.delete(entry.memory.id);
      } else {
        for (const entry of visibleInheritedEntries) next.add(entry.memory.id);
      }
      return next;
    });
  }

  async function add() {
    const content = draft.text.trim();
    if (!content || !ready || changing.current || closed || offline) return;
    changing.current = true;
    setBusy(true);
    setFailure(undefined);
    try {
      const created = await rpc<Memory>("memory.add", {
        scope: activeTarget.scope,
        scopeId: activeTarget.scopeId,
        content,
      });
      setExpandedIds((prev) => new Set(prev).add(created.id));
      clearDraft(draft);
      setComposerOpen(false);
      toast(t("已记下"), "success");
    } catch (error) {
      setFailure(error instanceof Error ? t(error.message) : t("保存失败"));
    } finally {
      changing.current = false;
      setBusy(false);
    }
  }

  async function update(
    memory: Memory,
    nextContent: string,
    nextTarget?: { scope: MemoryScope; scopeId: string },
  ) {
    if (changing.current || offline || todo.status === "archived") return;
    changing.current = true;
    setBusy(true);
    setFailure(undefined);
    try {
      const params: UpdateMemoryParams = {
        id: memory.id,
        content: nextContent,
        ...(nextTarget ? { scope: nextTarget.scope, scopeId: nextTarget.scopeId } : {}),
      };
      await rpc("memory.update", params);
      setExpandedIds((prev) => new Set(prev).add(memory.id));
      toast(t("已更新记忆"), "success");
    } catch (error) {
      setFailure(error instanceof Error ? t(error.message) : t("保存失败"));
      throw error;
    } finally {
      changing.current = false;
      setBusy(false);
    }
  }

  async function remove(memory: Memory) {
    if (changing.current || offline || todo.status === "archived" || !window.confirm(t("删除这条记忆？"))) return;
    changing.current = true;
    setBusy(true);
    setFailure(undefined);
    try {
      await rpc("memory.delete", { id: memory.id });
    } catch (error) {
      setFailure(error instanceof Error ? t(error.message) : t("删除失败"));
    } finally {
      changing.current = false;
      setBusy(false);
    }
  }

  async function enableAgentGlobalInheritance() {
    if (!agent || changing.current || offline) return;
    changing.current = true;
    setBusy(true);
    setFailure(undefined);
    try {
      await rpc("agent.update", { agentId: agent.id, inheritGlobalMemory: true });
      await refresh();
      toast(t("已开启继承全局公共记忆"), "success");
    } catch (error) {
      setFailure(error instanceof Error ? t(error.message) : t("保存失败"));
    } finally {
      changing.current = false;
      setBusy(false);
    }
  }

  function renderMemoryCard(
    memory: Memory,
    options?: { collapsible?: boolean; scopeBadge?: string; inactiveBadge?: string },
  ) {
    const anchor = `todo-memory-${memory.id}`;
    const session = memory.sourceSessionId
      ? bootstrap?.sessions.find((entry) => entry.id === memory.sourceSessionId)
      : undefined;
    const sourceAgent = session
      ? allAgents.find((entry) => entry.id === session.agentId)
      : undefined;
    const sourceAgentName = session
      ? sessionAgentState(session, allAgents).label
      : sourceAgent ? agentOptionLabel(sourceAgent) : undefined;
    const mutable = todo.status !== "archived";
    const collapsible = Boolean(options?.collapsible);
    return (
      <MemoryCard
        key={memory.id}
        memory={memory}
        anchor={anchor}
        sourceSession={session}
        sourceAgent={sourceAgent}
        sourceAgentName={sourceAgentName}
        scopeBadge={options?.scopeBadge}
        inactiveBadge={options?.inactiveBadge}
        scopeOptions={scopeOptions}
        collapsible={collapsible}
        expanded={!collapsible || expandedIds.has(memory.id)}
        onToggleExpand={collapsible ? () => toggleExpand(memory.id) : undefined}
        canEdit={mutable}
        canDelete={mutable}
        busy={busy}
        offline={offline}
        toast={toast}
        onOpenSession={onOpenSession}
        onUpdate={update}
        onDelete={remove}
      />
    );
  }

  function openComposerFor(key: string) {
    setTargetScopeKey(key);
    setComposerOpen(true);
  }

  function collapseComposer() {
    if (hasDraft) clearDraft(draft);
    setComposerOpen(false);
  }

  const emptyScopes = scopeOptions.filter((option) => {
    if (option.scope === "todo") return memories.length === 0;
    if (option.scope === "global") return globalMemories.length === 0;
    if (option.scope === "agent") return agentMemories.length === 0;
    return groupMemories.length === 0;
  });

  const breakdownParts = [
    memories.length > 0 ? t("本 Todo {0}", String(memories.length)) : "",
    agentMemories.length > 0 ? t("Agent {0}", String(agentMemories.length)) : "",
    groupMemories.length > 0 ? t("小组 {0}", String(groupMemories.length)) : "",
    inheritsGlobal && globalMemories.length > 0 ? t("全局 {0}", String(globalMemories.length)) : "",
  ].filter(Boolean);

  const hasAnyMemory = memories.length > 0 || inheritedEntries.length > 0;

  return (
    <section aria-label={t("记忆")}>
      <div className="memory-section-header">
        <div className="memory-section-header-main">
          <h2 className="settings-section-title">{t("记忆")}</h2>
          <span className="chip dim">{t("当前生效 {0} 条", String(effectiveCount))}</span>
          {breakdownParts.length > 1 ? (
            <span className="memory-injection-summary">{breakdownParts.join(" · ")}</span>
          ) : null}
        </div>
        <div className="memory-edit-buttons">
          {onManageMemories ? (
            <button
              type="button"
              className="ghost-button"
              onClick={onManageMemories}
            >
              <SlidersHorizontal size={13} aria-hidden="true" />
              <span>{t("去设置整理")}</span>
            </button>
          ) : null}
          {!closed ? (
            showComposer ? (
              <button
                type="button"
                className="ghost-button"
                disabled={busy}
                onClick={collapseComposer}
              >
                {t("收起")}
              </button>
            ) : (
              <button
                type="button"
                className="ghost-button"
                disabled={offline}
                data-tooltip={offline ? t("连接恢复后可用") : undefined}
                onClick={() => openComposerFor(scopeOptions[0].key)}
              >
                <PlusIcon size={13} aria-hidden="true" />
                <span>{t("记一条")}</span>
              </button>
            )
          ) : null}
        </div>
      </div>

      {agent && !inheritsGlobal ? (
        <div className="memory-layer-banner" role="note">
          <span>{t("当前 Agent（{0}）已关闭继承全局公共记忆，本 Todo 会话不会自动加载或检索全局条目。", agent.name)}</span>
          <button
            type="button"
            className="ghost-button"
            disabled={busy || offline}
            onClick={() => void enableAgentGlobalInheritance()}
          >
            {t("为 {0} 开启继承", agent.name)}
          </button>
        </div>
      ) : null}

      {showComposer ? (
        <MemoryComposer
          value={draft.text}
          scopeOptions={scopeOptions}
          selectedKey={activeTarget.key}
          onSelectScope={setTargetScopeKey}
          onChange={(text) => setDraft({ text })}
          onSubmit={add}
          onCancel={collapseComposer}
          autoFocus={!hasDraft}
          ready={ready}
          offline={offline}
          busy={busy}
          lengthErrorId="todo-memory-length"
          placeholder={
            activeScope === "global"
              ? t("记给所有继承全局记忆的 Agent 共享的公共信息（如 HDFS/集群路径、通用约定，支持 Markdown）")
              : activeScope === "agent" && agent
                ? t("记给 {0} 的跨任务个人记忆，例如「排查问题不需要使用某类开发技能」（支持 Markdown）", agent.name)
                : activeScope === "group" && group
                  ? t("记给小组「{0}」共享的工作规范或经验（支持 Markdown）", group.name)
                  : t("记一条结论，例如「CI 只在 Linux 上失败，因为路径大小写」（支持 Markdown）")
          }
        />
      ) : null}

      {failure || error ? <p className="todo-inline-error" role="alert">{failure ?? error?.message}</p> : null}

      {hasAnyMemory ? (
        <>
          {memories.length > 0 ? (
            <div className="memory-layer-section">
              <div className="memory-layer-head">
                <h3>{t("本 Todo 记忆 · {0}", String(memories.length))}</h3>
                <span className="settings-row-meta">{t("仅对当前 Todo 生效 · Agent 只读读取")}</span>
              </div>
              <div className="memory-cards">
                {memories.map((memory) => renderMemoryCard(memory))}
              </div>
            </div>
          ) : !closed ? (
            <div className="memory-todo-empty-hint">
              <span>{t("本 Todo 暂无专属记忆，可随时记下仅用于当前任务的约束或结论。")}</span>
              <button
                type="button"
                className="memory-action-button"
                disabled={offline}
                onClick={() => openComposerFor(scopeOptions[0].key)}
              >
                {t("+ 记在本 Todo")}
              </button>
            </div>
          ) : null}

          {inheritedEntries.length > 0 ? (
            <div className="memory-layer-section memory-inherited-section">
              <div className="memory-inherited-head">
                <div className="memory-layer-head">
                  <h3>{t("自动继承的记忆 · {0}", String(inheritedEntries.length))}</h3>
                  <span className="settings-row-meta">{t("默认折叠摘要，点击展开查看与编辑")}</span>
                </div>
                <div className="memory-inherited-controls">
                  {inheritedLayerTabs.length >= 2 ? (
                    <div className="memory-scope-tabs" role="tablist" aria-label={t("筛选继承层级")}>
                      <button
                        type="button"
                        role="tab"
                        aria-selected={activeInheritedFilter === "all"}
                        className={`choice-pill${activeInheritedFilter === "all" ? " active" : ""}`}
                        onClick={() => setInheritedFilter("all")}
                      >
                        {t("全部 {0}", String(inheritedEntries.length))}
                      </button>
                      {inheritedLayerTabs.map((layer) => (
                        <button
                          key={layer.id}
                          type="button"
                          role="tab"
                          aria-selected={activeInheritedFilter === layer.id}
                          className={`choice-pill${activeInheritedFilter === layer.id ? " active" : ""}`}
                          onClick={() => setInheritedFilter(layer.id)}
                        >
                          {layer.label} {layer.count}
                        </button>
                      ))}
                    </div>
                  ) : null}
                  <button
                    type="button"
                    className="memory-action-button"
                    onClick={toggleAllInherited}
                  >
                    {allInheritedExpanded ? t("全部收起") : t("展开全部")}
                  </button>
                </div>
              </div>
              <div className="memory-cards">
                {visibleInheritedEntries.map((entry) =>
                  renderMemoryCard(entry.memory, {
                    collapsible: true,
                    scopeBadge: entry.scopeBadge,
                    inactiveBadge: entry.inactiveBadge,
                  }),
                )}
              </div>
            </div>
          ) : null}
        </>
      ) : (
        <div className="settings-panel memory-empty-panel">
          <p className="settings-empty">
            {t("还没有记忆。在这里记下的环境路径、约束或结论会在会话启动与 recall 时自动带给 Agent。")}
          </p>
        </div>
      )}

      {!closed && emptyScopes.length > 0 ? (
        <div className="memory-empty-scopes">
          <span className="settings-row-meta">{t("空白层级：")}</span>
          {emptyScopes.map((option) => (
            <button
              key={option.key}
              type="button"
              className="memory-empty-scope-chip"
              disabled={offline}
              onClick={() => openComposerFor(option.key)}
            >
              + {option.label}
            </button>
          ))}
        </div>
      ) : null}
    </section>
  );
}
