import { PlusIcon, SlidersHorizontal } from "lucide-react";
import { useMemo, useRef, useState } from "react";
import type { Memory, MemoryMode, Session, Todo } from "../protocol";
import { useApp } from "../state";
import { useConversationDraft } from "../lib/conversation-drafts";
import { t } from "../lib/i18n";
import { agentNameForId, agentOptionLabel, latestSessionGroupSnapshot, sessionAgentState } from "../lib/entityLifecycle";
import { projectName } from "../lib/personalProjects";
import {
  computeMemoryBudget,
  withMemoryDraft,
} from "../lib/memoryContext";
import {
  MemoryBudgetNotice,
  MemoryCard,
  MemoryComposer,
  memoryHeadline,
  memoryScopeKey,
  type MemoryScopeOption,
  type MemoryUpdateInput,
} from "./MemoryEditor";
import { MemorySyncBadge, useMemorySyncStatus } from "./MemorySyncBadge";

type InheritedFilter = "all" | "project" | "global";

function sortLatest(list: readonly Memory[]): Memory[] {
  return [...list].sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
}

/**
 * Durable conclusions across Todo, Project, and Global scopes.
 * Maintained by the user here; Agents read rules and index entries from disk.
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
  const [composerTitle, setComposerTitle] = useState("");
  const [composerMode, setComposerMode] = useState<MemoryMode>("on_demand");
  const [expandedIds, setExpandedIds] = useState<ReadonlySet<string>>(() => new Set());
  const [inheritedFilter, setInheritedFilter] = useState<InheritedFilter>("all");

  const allMemories = bootstrap?.memories ?? [];
  const projects = bootstrap?.projects ?? [];
  const project = todo.projectId
    ? projects.find((entry) => entry.id === todo.projectId)
    : undefined;
  const projectLabel = project
    ? projectName(project, t("个人待办"))
    : todo.projectId
      ? t("已删除的项目")
      : undefined;

  const memories = useMemo(
    () => sortLatest(allMemories.filter((memory) => memory.scope === "todo" && memory.scopeId === todo.id)),
    [allMemories, todo.id],
  );
  const projectMemories = useMemo(
    () => (todo.projectId
      ? sortLatest(allMemories.filter((memory) => memory.scope === "project" && memory.scopeId === todo.projectId))
      : []),
    [allMemories, todo.projectId],
  );
  const globalMemories = useMemo(
    () => sortLatest(allMemories.filter((memory) => memory.scope === "global")),
    [allMemories],
  );

  const allAgents = bootstrap?.agents ?? [];
  const allGroups = bootstrap?.groups ?? [];
  const group = allGroups.find((entry) => entry.id === todo.groupId);
  const latestSession = (bootstrap?.sessions ?? [])
    .filter((session) => session.todoId === todo.id && session.status !== "archived")
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))[0];
  const projectDefaultAgentId = todo.projectId
    ? projects.find((entry) => entry.id === todo.projectId)?.defaultAgentId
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

  const scopeOptions = useMemo<MemoryScopeOption[]>(() => {
    const list: MemoryScopeOption[] = [
      { key: memoryScopeKey("todo", todo.id), scope: "todo", scopeId: todo.id, label: t("本 Todo") },
    ];
    if (todo.projectId) {
      list.push({
        key: memoryScopeKey("project", todo.projectId),
        scope: "project",
        scopeId: todo.projectId,
        label: t("项目 · {0}", projectLabel ?? todo.projectId),
      });
    }
    list.push({ key: "global:global", scope: "global", scopeId: "global", label: t("全局公共") });
    return list;
  }, [projectLabel, todo.id, todo.projectId]);

  const activeTarget = scopeOptions.find((option) => option.key === targetScopeKey) ?? scopeOptions[0];
  const activeScope = activeTarget.scope;
  const closed = todo.status === "done" || todo.status === "archived";
  const offline = connection !== "online";
  const inheritsGlobal = agent ? agent.inheritGlobalMemory !== false : true;
  const hasDraft = Boolean(draft.text.trim());
  const showComposer = !closed && (composerOpen || hasDraft);
  const syncStatus = useMemorySyncStatus(latestSession?.id);
  const omittedIds = useMemo(
    () => new Set(syncStatus?.omittedIds ?? []),
    [syncStatus],
  );

  const budgetMemories = useMemo(() => {
    if (!showComposer || !hasDraft) return allMemories;
    return withMemoryDraft(allMemories, {
      scope: activeTarget.scope,
      scopeId: activeTarget.scopeId,
      title: composerTitle.trim() || undefined,
      mode: composerMode,
      content: draft.text,
    });
  }, [activeTarget.scope, activeTarget.scopeId, allMemories, composerMode, composerTitle, draft.text, hasDraft, showComposer]);
  const budget = useMemo(
    () => computeMemoryBudget(budgetMemories, {
      todoId: todo.id,
      projectId: todo.projectId ?? undefined,
      includeGlobal: inheritsGlobal,
    }),
    [budgetMemories, inheritsGlobal, todo.id, todo.projectId],
  );

  const effectiveCount =
    memories.length +
    projectMemories.length +
    (inheritsGlobal ? globalMemories.length : 0);

  const inheritedEntries = useMemo(() => {
    const list: { memory: Memory; scopeBadge: string; inactiveBadge?: string }[] = [];
    if (projectMemories.length) {
      for (const memory of projectMemories) {
        list.push({
          memory,
          scopeBadge: t("项目 · {0}", projectLabel ?? t("已删除的项目")),
        });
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
  }, [agent, globalMemories, inheritsGlobal, projectLabel, projectMemories]);

  const inheritedLayerTabs = useMemo(() => {
    const layers: { id: Exclude<InheritedFilter, "all">; label: string; count: number }[] = [];
    if (projectMemories.length > 0) layers.push({ id: "project", label: t("项目"), count: projectMemories.length });
    if (globalMemories.length > 0) layers.push({ id: "global", label: t("全局公共"), count: globalMemories.length });
    return layers;
  }, [globalMemories.length, projectMemories.length]);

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
        title: composerTitle.trim() || memoryHeadline(content),
        mode: composerMode,
        content,
      });
      setExpandedIds((prev) => new Set(prev).add(created.id));
      clearDraft(draft);
      setComposerOpen(false);
      setComposerTitle("");
      setComposerMode("on_demand");
      toast(t("已记下"), "success");
    } catch (error) {
      setFailure(error instanceof Error ? t(error.message) : t("保存失败"));
    } finally {
      changing.current = false;
      setBusy(false);
    }
  }

  async function update(memory: Memory, next: MemoryUpdateInput) {
    if (changing.current || offline || todo.status === "archived") return;
    changing.current = true;
    setBusy(true);
    setFailure(undefined);
    try {
      await rpc("memory.update", {
        id: memory.id,
        title: next.title,
        mode: next.mode,
        content: next.content,
        ...(next.target ? { scope: next.target.scope, scopeId: next.target.scopeId } : {}),
      });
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
        omitted={omittedIds.has(memory.id)}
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
    if (option.scope === "project") return projectMemories.length === 0;
    return globalMemories.length === 0;
  });

  const breakdownParts = [
    memories.length > 0 ? t("本 Todo {0}", String(memories.length)) : "",
    projectMemories.length > 0 ? t("项目 {0}", String(projectMemories.length)) : "",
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
          {latestSession ? (
            <MemorySyncBadge sessionId={latestSession.id} status={syncStatus ?? null} />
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

      <p className="memory-section-guidance">
        {t("仅填写本 Todo 专属约定或阶段工作笔记；项目工程规则请写到仓库 AGENTS.md 或「项目记忆（常驻规则）」。")}
      </p>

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

      <MemoryBudgetNotice budget={budget} />

      {showComposer ? (
        <MemoryComposer
          value={draft.text}
          title={composerTitle}
          mode={composerMode}
          scopeOptions={scopeOptions}
          selectedKey={activeTarget.key}
          onSelectScope={setTargetScopeKey}
          onChange={(text) => setDraft({ text })}
          onTitleChange={setComposerTitle}
          onModeChange={setComposerMode}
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
              : activeScope === "project" && projectLabel
                ? t("记给项目「{0}」的本地常驻规则或参考资料（不提交 Git，支持 Markdown）", projectLabel)
                : t("记下仅属于当前 Todo 的约定或阶段笔记（支持 Markdown）")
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
                <span className="settings-row-meta">{t("仅对当前 Todo 生效 · 自动带入后续会话")}</span>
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
