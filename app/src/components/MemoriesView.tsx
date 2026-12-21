import { BookOpenIcon, BotIcon, GlobeIcon, LayersIcon, ListTodoIcon, PlusIcon, UsersIcon } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import type { Memory, Todo, UpdateMemoryParams } from "../protocol";
import { useApp } from "../state";
import { copyTextWithFeedback } from "../lib/clipboard";
import { dateTime } from "../lib/format";
import { t } from "../lib/i18n";
import { agentOptionLabel, groupOptionLabel } from "../lib/entityLifecycle";
import { summarizeTodoTitle } from "../lib/todos";
import { ToggleSwitch } from "./ChoiceControls";
import {
  MEMORY_MAX_CHARS,
  memoryCharLength,
  memoryHeadline,
  memoryPreview,
  memoryScopeKey,
  type MemoryScopeOption,
} from "./MemoryEditor";
import { MemoryRichEditor } from "./MemoryRichEditor";
import { SettingsPage } from "./SettingsPage";

const ALL_TREE_KEY = "all";
const TODO_ALL_TREE_KEY = "todo:all";
const PROMPT_INJECTION_LIMIT = 8;

function sortLatest(list: readonly Memory[]): Memory[] {
  return [...list].sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
}

export function MemoriesView({ onOpenTodo }: { onOpenTodo?: (todo: Todo) => void } = {}) {
  const { bootstrap, connection, rpc, refresh, toast } = useApp();
  const agents = bootstrap?.agents ?? [];
  const groups = bootstrap?.groups ?? [];
  const todos = bootstrap?.todos ?? [];
  const memories = bootstrap?.memories ?? [];

  const [selectedTreeKey, setSelectedTreeKey] = useState<string>(ALL_TREE_KEY);
  const [selectedNoteId, setSelectedNoteId] = useState<string | "new" | null>(null);
  const [search, setSearch] = useState("");
  const [editorText, setEditorText] = useState("");
  const [targetScopeKey, setTargetScopeKey] = useState<string>("global:global");
  const [baseline, setBaseline] = useState<{ noteKey: string; content: string; scopeKey: string }>({
    noteKey: "",
    content: "",
    scopeKey: "global:global",
  });
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string>();
  const mutating = useRef(false);
  const offline = connection !== "online";

  const agentById = useMemo(() => new Map(agents.map((entry) => [entry.id, entry])), [agents]);
  const groupById = useMemo(() => new Map(groups.map((entry) => [entry.id, entry])), [groups]);
  const todoById = useMemo(() => new Map(todos.map((entry) => [entry.id, entry])), [todos]);

  const scopeOptions = useMemo<MemoryScopeOption[]>(() => [
    { key: "global:global", scope: "global", scopeId: "global", label: t("全局公共"), shortLabel: t("全局公共") },
    ...groups.map((group) => ({
      key: memoryScopeKey("group", group.id),
      scope: "group" as const,
      scopeId: group.id,
      label: t("小组共享 · {0}", groupOptionLabel(group)),
      shortLabel: t("小组 · {0}", groupOptionLabel(group)),
    })),
    ...agents.map((agent) => ({
      key: memoryScopeKey("agent", agent.id),
      scope: "agent" as const,
      scopeId: agent.id,
      label: t("Agent 个人 · {0}", agentOptionLabel(agent)),
      shortLabel: t("Agent · {0}", agentOptionLabel(agent)),
    })),
  ], [agents, groups]);

  function scopeShortLabel(memory: Memory): string {
    if (memory.scope === "global") return t("全局公共");
    if (memory.scope === "group") {
      const group = groupById.get(memory.scopeId);
      return group ? t("小组 · {0}", groupOptionLabel(group)) : t("小组 · {0}", t("已删除的小组"));
    }
    if (memory.scope === "agent") {
      const agent = agentById.get(memory.scopeId);
      return agent ? t("Agent · {0}", agentOptionLabel(agent)) : t("Agent · {0}", t("已删除的 Agent"));
    }
    const todo = todoById.get(memory.scopeId);
    return todo ? t("Todo · {0}", summarizeTodoTitle(todo.title)) : t("Todo 记忆");
  }

  const normalizedQuery = search.trim().toLocaleLowerCase();

  const matchesQuery = useMemo(() => {
    return (memory: Memory) => {
      if (!normalizedQuery) return true;
      if (memory.content.toLocaleLowerCase().includes(normalizedQuery)) return true;
      return scopeShortLabel(memory).toLocaleLowerCase().includes(normalizedQuery);
    };
  }, [agentById, groupById, normalizedQuery, todoById]);

  const { countsByKey, allMatchingCount, todoMatchingCount } = useMemo(() => {
    const counts = new Map<string, number>();
    let allCount = 0;
    let todoCount = 0;
    for (const memory of memories) {
      if (!matchesQuery(memory)) continue;
      allCount += 1;
      if (memory.scope === "todo") {
        todoCount += 1;
        continue;
      }
      const key = memoryScopeKey(memory.scope, memory.scopeId);
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return { countsByKey: counts, allMatchingCount: allCount, todoMatchingCount: todoCount };
  }, [matchesQuery, memories]);

  const activeScopeOption = scopeOptions.find((option) => option.key === selectedTreeKey);
  const treeTitle = selectedTreeKey === ALL_TREE_KEY
    ? t("全部记忆")
    : selectedTreeKey === TODO_ALL_TREE_KEY
      ? t("Todo 记忆")
      : activeScopeOption?.label ?? t("全局公共");

  const totalCountInActiveTree = useMemo(() => {
    if (selectedTreeKey === ALL_TREE_KEY) return memories.length;
    if (selectedTreeKey === TODO_ALL_TREE_KEY) return memories.filter((entry) => entry.scope === "todo").length;
    return memories.filter((entry) => entry.scope !== "todo" && memoryScopeKey(entry.scope, entry.scopeId) === selectedTreeKey).length;
  }, [memories, selectedTreeKey]);

  const scopedMemories = useMemo(() => {
    const scoped = memories.filter((entry) => {
      if (selectedTreeKey === ALL_TREE_KEY) return true;
      if (selectedTreeKey === TODO_ALL_TREE_KEY) return entry.scope === "todo";
      if (entry.scope === "todo") return false;
      return memoryScopeKey(entry.scope, entry.scopeId) === selectedTreeKey;
    });
    return sortLatest(scoped.filter(matchesQuery));
  }, [matchesQuery, memories, selectedTreeKey]);

  const activeMemory = useMemo(() => {
    if (selectedNoteId === "new") return undefined;
    if (selectedNoteId) {
      const found = scopedMemories.find((entry) => entry.id === selectedNoteId);
      if (found) return found;
    }
    return scopedMemories[0];
  }, [scopedMemories, selectedNoteId]);

  const defaultCreateScopeKey = activeScopeOption?.key ?? "global:global";
  const currentScopeKey = activeMemory
    ? memoryScopeKey(activeMemory.scope, activeMemory.scopeId)
    : defaultCreateScopeKey;
  const activeKey = activeMemory ? activeMemory.id : `new:${selectedTreeKey}`;
  const isDirty = activeMemory
    ? editorText !== baseline.content || targetScopeKey !== baseline.scopeKey
    : editorText.trim() !== "";

  useEffect(() => {
    const nextContent = activeMemory?.content ?? "";
    const nextScopeKey = activeMemory ? memoryScopeKey(activeMemory.scope, activeMemory.scopeId) : defaultCreateScopeKey;
    if (baseline.noteKey !== activeKey) {
      setEditorText(nextContent);
      setTargetScopeKey(nextScopeKey);
      setBaseline({ noteKey: activeKey, content: nextContent, scopeKey: nextScopeKey });
      setFailure(undefined);
      return;
    }
    if (activeMemory && !isDirty && (baseline.content !== nextContent || baseline.scopeKey !== nextScopeKey)) {
      setEditorText(nextContent);
      setTargetScopeKey(nextScopeKey);
      setBaseline({ noteKey: activeKey, content: nextContent, scopeKey: nextScopeKey });
    }
  }, [activeKey, activeMemory, baseline.content, baseline.noteKey, baseline.scopeKey, defaultCreateScopeKey, isDirty]);

  function confirmDiscard(): boolean {
    if (!isDirty) return true;
    return window.confirm(t("当前记忆有未保存修改，确定放弃并切换？"));
  }

  function selectTreeNode(key: string) {
    if (key === selectedTreeKey && selectedNoteId !== "new") return;
    if (!confirmDiscard()) return;
    setSelectedTreeKey(key);
    setSelectedNoteId(null);
    setFailure(undefined);
  }

  function selectNote(id: string) {
    if (activeMemory?.id === id && selectedNoteId !== "new") return;
    if (!confirmDiscard()) return;
    setSelectedNoteId(id);
    setFailure(undefined);
  }

  function startNewNote() {
    if (selectedNoteId === "new" && !isDirty) return;
    if (!confirmDiscard()) return;
    setSelectedNoteId("new");
    setEditorText("");
    setTargetScopeKey(defaultCreateScopeKey);
    setBaseline({ noteKey: `new:${selectedTreeKey}`, content: "", scopeKey: defaultCreateScopeKey });
    setFailure(undefined);
  }

  function cancelNewNote() {
    if (!confirmDiscard()) return;
    setSelectedNoteId(null);
    setFailure(undefined);
  }

  const inheritingCount = agents.filter((agent) => agent.inheritGlobalMemory !== false).length;
  const globalCount = memories.filter((entry) => entry.scope === "global").length;
  const activeAgent = activeScopeOption?.scope === "agent"
    ? agentById.get(activeScopeOption.scopeId)
    : undefined;
  const activeGroup = activeScopeOption?.scope === "group"
    ? groupById.get(activeScopeOption.scopeId)
    : undefined;
  const activeMemoryTodo = activeMemory?.scope === "todo" ? todoById.get(activeMemory.scopeId) : undefined;
  const activeNoteScopeOption = scopeOptions.find((option) => option.key === currentScopeKey);

  const trimmed = editorText.trim();
  const charCount = memoryCharLength(editorText);
  const tooLong = charCount > MEMORY_MAX_CHARS;
  const targetOption = scopeOptions.find((option) => option.key === targetScopeKey) ?? scopeOptions[0];
  const scopeChanged = Boolean(activeMemory && targetOption && targetOption.key !== currentScopeKey);
  const canSave = Boolean(
    !busy && !offline && trimmed && !tooLong && (!activeMemory || isDirty),
  );

  async function saveCurrent() {
    if (!canSave || mutating.current) return;
    mutating.current = true;
    setBusy(true);
    setFailure(undefined);
    try {
      if (activeMemory) {
        const params: UpdateMemoryParams = {
          id: activeMemory.id,
          content: editorText,
          ...(scopeChanged && targetOption ? { scope: targetOption.scope, scopeId: targetOption.scopeId } : {}),
        };
        await rpc("memory.update", params);
        setBaseline({
          noteKey: activeMemory.id,
          content: editorText,
          scopeKey: scopeChanged && targetOption ? targetOption.key : currentScopeKey,
        });
        if (scopeChanged && targetOption && selectedTreeKey !== ALL_TREE_KEY) {
          setSelectedTreeKey(targetOption.key);
        }
        setSelectedNoteId(activeMemory.id);
        toast(t("已更新记忆"), "success");
      } else {
        const createTarget = targetOption ?? scopeOptions[0];
        const created = await rpc<Memory>("memory.add", {
          scope: createTarget.scope,
          scopeId: createTarget.scopeId,
          content: trimmed,
        });
        const createdKey = memoryScopeKey(created.scope, created.scopeId);
        setBaseline({
          noteKey: created.id,
          content: created.content,
          scopeKey: createdKey,
        });
        setEditorText(created.content);
        if (selectedTreeKey !== ALL_TREE_KEY && createdKey !== selectedTreeKey) {
          setSelectedTreeKey(createdKey);
        }
        setSelectedNoteId(created.id);
        toast(t("已记下"), "success");
      }
    } catch (error) {
      setFailure(error instanceof Error ? t(error.message) : t("保存失败"));
    } finally {
      mutating.current = false;
      setBusy(false);
    }
  }

  async function removeCurrent() {
    if (!activeMemory || mutating.current || offline || !window.confirm(t("删除这条记忆？"))) return;
    mutating.current = true;
    setBusy(true);
    setFailure(undefined);
    try {
      await rpc("memory.delete", { id: activeMemory.id });
      setSelectedNoteId(null);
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

  const editorScope = activeMemory
    ? activeMemory.scope
    : targetOption.scope;
  const editorAgent = editorScope === "agent"
    ? agentById.get(activeMemory ? activeMemory.scopeId : targetOption.scopeId)
    : undefined;
  const editorGroup = editorScope === "group"
    ? groupById.get(activeMemory ? activeMemory.scopeId : targetOption.scopeId)
    : undefined;

  const placeholder = editorScope === "global"
    ? t("记给所有继承全局记忆的 Agent 共享的基础设施、路径或长期约定（支持 Markdown 所见即所得）")
    : editorScope === "agent"
      ? t("记给「{0}」的个人偏好或跨任务规则（支持 Markdown 所见即所得）", editorAgent ? agentOptionLabel(editorAgent) : "")
      : editorScope === "group"
        ? t("记给「{0}」小组成员共享的工作规范与结论（支持 Markdown 所见即所得）", editorGroup ? groupOptionLabel(editorGroup) : "")
        : t("编辑当前 Todo 记忆（可在下方迁移到全局公共、小组或 Agent 长期复用）");

  const editorHeading = selectedNoteId === "new"
    ? t("新建记忆 · {0}", targetOption.label)
    : activeMemory
      ? activeNoteScopeOption?.label ?? scopeShortLabel(activeMemory)
      : treeTitle;

  const showListScopeBadge = selectedTreeKey === ALL_TREE_KEY || selectedTreeKey === TODO_ALL_TREE_KEY;
  const scopeOverLimit = selectedTreeKey !== ALL_TREE_KEY &&
    selectedTreeKey !== TODO_ALL_TREE_KEY &&
    scopedMemories.length > PROMPT_INJECTION_LIMIT;

  return (
    <SettingsPage
      wide
      title={t("记忆")}
      subtitle={t("按层级集中梳理全部记忆：支持跨层级检索、将 Todo 结论沉淀为长期共享记忆，以及管理 Agent 继承开关。")}
      action={
        <input
          type="search"
          className="memories-search-input"
          aria-label={t("筛选记忆")}
          placeholder={t("按关键词筛选全部记忆…")}
          value={search}
          onChange={(event) => setSearch(event.currentTarget.value)}
        />
      }
    >
      <div className="memory-workspace-split">
        <aside className="memory-tree-pane" aria-label={t("记忆层级目录")}>
          <div className="memory-tree-section">
            <button
              type="button"
              className="memory-tree-item"
              data-active={selectedTreeKey === ALL_TREE_KEY || undefined}
              onClick={() => selectTreeNode(ALL_TREE_KEY)}
            >
              <LayersIcon size={14} className="memory-tree-icon" aria-hidden="true" />
              <span className="memory-tree-label">{t("全部记忆")}</span>
              <span className="memory-tree-count">{allMatchingCount}</span>
            </button>
          </div>

          <div className="memory-tree-section">
            <div className="memory-tree-heading">{t("全局")}</div>
            <button
              type="button"
              className="memory-tree-item"
              data-active={selectedTreeKey === "global:global" || undefined}
              onClick={() => selectTreeNode("global:global")}
            >
              <GlobeIcon size={14} className="memory-tree-icon" aria-hidden="true" />
              <span className="memory-tree-label">{t("全局公共")}</span>
              <span className="memory-tree-count">{countsByKey.get("global:global") ?? 0}</span>
            </button>
          </div>

          {groups.length > 0 ? (
            <div className="memory-tree-section">
              <div className="memory-tree-heading">{t("小组共享")}</div>
              {groups.map((group) => {
                const key = memoryScopeKey("group", group.id);
                return (
                  <button
                    key={group.id}
                    type="button"
                    className="memory-tree-item"
                    data-active={selectedTreeKey === key || undefined}
                    onClick={() => selectTreeNode(key)}
                  >
                    <UsersIcon size={14} className="memory-tree-icon" aria-hidden="true" />
                    <span className="memory-tree-label" data-tooltip={groupOptionLabel(group)} data-tooltip-overflow="">{groupOptionLabel(group)}</span>
                    <span className="memory-tree-count">{countsByKey.get(key) ?? 0}</span>
                  </button>
                );
              })}
            </div>
          ) : null}

          {agents.length > 0 ? (
            <div className="memory-tree-section">
              <div className="memory-tree-heading">{t("Agent 个人")}</div>
              {agents.map((agent) => {
                const key = memoryScopeKey("agent", agent.id);
                const inherits = agent.inheritGlobalMemory !== false;
                return (
                  <button
                    key={agent.id}
                    type="button"
                    className="memory-tree-item"
                    data-active={selectedTreeKey === key || undefined}
                    data-tooltip={inherits ? t("已继承全局公共记忆") : t("已关闭继承全局公共记忆")}
                    onClick={() => selectTreeNode(key)}
                  >
                    <BotIcon size={14} className="memory-tree-icon" aria-hidden="true" />
                    <span className="memory-tree-label" data-tooltip={agentOptionLabel(agent)} data-tooltip-overflow="">{agentOptionLabel(agent)}</span>
                    {!inherits ? <span className="memory-tree-muted-tag">{t("未继承")}</span> : null}
                    <span className="memory-tree-count">{countsByKey.get(key) ?? 0}</span>
                  </button>
                );
              })}
            </div>
          ) : null}

          <div className="memory-tree-section">
            <div className="memory-tree-heading">{t("任务沉淀")}</div>
            <button
              type="button"
              className="memory-tree-item"
              data-active={selectedTreeKey === TODO_ALL_TREE_KEY || undefined}
              onClick={() => selectTreeNode(TODO_ALL_TREE_KEY)}
            >
              <ListTodoIcon size={14} className="memory-tree-icon" aria-hidden="true" />
              <span className="memory-tree-label">{t("Todo 记忆")}</span>
              <span className="memory-tree-count">{todoMatchingCount}</span>
            </button>
          </div>
        </aside>

        <section className="memory-list-pane" aria-label={t("记忆条目列表")}>
          <div className="memory-list-header">
            <div className="memory-list-header-title">
              <strong>{treeTitle}</strong>
              <span className="memory-tree-count">{scopedMemories.length}</span>
            </div>
            <button
              type="button"
              className="ghost-button memory-list-add-btn"
              disabled={busy || offline}
              onClick={startNewNote}
            >
              <PlusIcon size={13} aria-hidden="true" />
              <span>{t("新建")}</span>
            </button>
          </div>

          {scopeOverLimit ? (
            <p className="memory-list-hint">
              {t("首轮自动注入最多 {0} 条（其余仍可通过 recall 检索）", String(PROMPT_INJECTION_LIMIT))}
            </p>
          ) : null}

          <div className="memory-list-items" role="listbox" aria-label={treeTitle}>
            {selectedNoteId === "new" ? (
              <button
                type="button"
                role="option"
                aria-selected={true}
                className="memory-list-item"
                data-active="true"
              >
                <span className="memory-list-item-title">{t("新条目草稿")}</span>
                <span className="memory-list-item-meta">{targetOption.shortLabel ?? targetOption.label}</span>
              </button>
            ) : null}

            {scopedMemories.map((memory) => {
              const selected = activeMemory?.id === memory.id;
              const preview = memoryPreview(memory.content, 64);
              return (
                <button
                  key={memory.id}
                  type="button"
                  role="option"
                  aria-selected={selected}
                  className="memory-list-item"
                  data-active={selected || undefined}
                  onClick={() => selectNote(memory.id)}
                >
                  <span className="memory-list-item-title">{memoryHeadline(memory.content)}</span>
                  {preview ? <span className="memory-list-item-preview">{preview}</span> : null}
                  <span className="memory-list-item-meta">
                    {showListScopeBadge ? (
                      <span className="memory-scope-pill" data-scope={memory.scope}>
                        {scopeShortLabel(memory)}
                      </span>
                    ) : null}
                    <span>{memory.sourceSessionId ? t("Agent") : t("手动")}</span>
                    <span>{dateTime(memory.updatedAt)}</span>
                  </span>
                </button>
              );
            })}

            {scopedMemories.length === 0 && selectedNoteId !== "new" ? (
              <div className="memory-list-empty">
                {normalizedQuery && totalCountInActiveTree > 0 ? (
                  <>
                    <p className="settings-row-meta">{t("当前层级下没有匹配的条目。")}</p>
                    {selectedTreeKey !== ALL_TREE_KEY && allMatchingCount > 0 ? (
                      <button
                        type="button"
                        className="ghost-button"
                        onClick={() => selectTreeNode(ALL_TREE_KEY)}
                      >
                        {t("查看全部匹配（{0} 条）", String(allMatchingCount))}
                      </button>
                    ) : null}
                  </>
                ) : (
                  <p className="settings-row-meta">
                    {selectedTreeKey === TODO_ALL_TREE_KEY
                      ? t("还没有 Todo 级记忆；可在任意 Todo 的「记忆」页签记下，或在此查看并沉淀到全局。")
                      : t("这一层还没有记忆，可在右侧直接写第一条。")}
                  </p>
                )}
              </div>
            ) : null}
          </div>
        </section>

        <section className="memory-editor-pane" aria-label={editorHeading}>
          <div className="memories-target-bar">
            <div className="memory-pane-heading">
              <strong>{editorHeading}</strong>
              <span className="settings-row-meta">
                {activeAgent ? (
                  activeAgent.inheritGlobalMemory !== false
                    ? t("跨所有 Todo 自动注入 · 已继承全局公共记忆")
                    : t("跨所有 Todo 自动注入 · 已关闭继承全局公共记忆")
                ) : activeMemory?.scope === "todo" ? (
                  activeMemoryTodo
                    ? t("来自 Todo「{0}」· 可在下方迁移为共享记忆", summarizeTodoTitle(activeMemoryTodo.title))
                    : t("仅对所属 Todo 生效 · 可在下方迁移为共享记忆")
                ) : editorScope === "group" ? (
                  t("同组所有成员启动与 recall 时可见")
                ) : (
                  t("全局公共当前已对 {0}/{1} 个 Agent 生效（可在对应 Agent 页控制继承）", String(inheritingCount), String(agents.length))
                )}
              </span>
            </div>

            {activeAgent ? (
              <label className="memory-agent-inherit-bar">
                <ToggleSwitch
                  checked={activeAgent.inheritGlobalMemory !== false}
                  disabled={busy || offline}
                  aria-label={t("为 {0} 继承全局公共记忆", activeAgent.name)}
                  onChange={(next) => void toggleAgentGlobalInheritance(activeAgent.id, next)}
                />
                <span>{t("继承全局公共记忆（共 {0} 条）", String(globalCount))}</span>
              </label>
            ) : activeMemory?.scope === "todo" && activeMemoryTodo && onOpenTodo ? (
              <button
                type="button"
                className="ghost-button"
                onClick={() => onOpenTodo(activeMemoryTodo)}
              >
                <BookOpenIcon size={13} aria-hidden="true" />
                <span>{t("打开 Todo")}</span>
              </button>
            ) : null}
          </div>

          <MemoryRichEditor
            value={editorText}
            placeholder={placeholder}
            ariaLabel={editorHeading}
            disabled={busy || offline}
            invalid={tooLong}
            describedBy={tooLong ? "settings-memory-length" : undefined}
            minHeight={340}
            onChange={setEditorText}
            onSave={() => {
              if (canSave) void saveCurrent();
            }}
          />

          {tooLong ? (
            <p id="settings-memory-length" className="todo-inline-error" role="alert">
              {t("记忆最多可保存 {0} 个字符。", MEMORY_MAX_CHARS)}
            </p>
          ) : null}
          {failure ? <p className="todo-inline-error" role="alert">{failure}</p> : null}

          <div className="memory-pane-footer">
            <div className="memory-composer-hints">
              <span className="memory-char-count" data-over={tooLong || undefined}>
                {charCount} / {MEMORY_MAX_CHARS}
              </span>
              <span>
                {isDirty
                  ? t("未保存 · ⌘S 保存")
                  : activeMemory
                    ? t("更新于 {0}", dateTime(activeMemory.updatedAt))
                    : t("所见即所得 · ⌘S 保存")}
              </span>
            </div>

            <div className="memory-edit-buttons">
              {activeMemory ? (
                <>
                  <label className="memory-edit-scope">
                    <span>{t("迁移到")}</span>
                    <select
                      aria-label={t("迁移到")}
                      value={targetScopeKey}
                      disabled={busy || offline}
                      onChange={(event) => setTargetScopeKey(event.currentTarget.value)}
                    >
                      {activeMemory.scope === "todo" ? (
                        <option value={currentScopeKey}>{scopeShortLabel(activeMemory)}</option>
                      ) : null}
                      {scopeOptions.map((option) => (
                        <option key={option.key} value={option.key}>
                          {option.shortLabel ?? option.label}
                        </option>
                      ))}
                    </select>
                  </label>
                  <button
                    type="button"
                    className="memory-action-button"
                    onClick={() => void copyTextWithFeedback(editorText, toast)}
                  >
                    {t("复制")}
                  </button>
                  <button
                    type="button"
                    className="memory-action-button danger"
                    disabled={busy || offline}
                    data-tooltip={offline ? t("连接恢复后可用") : undefined}
                    onClick={() => void removeCurrent()}
                  >
                    {t("删除")}
                  </button>
                </>
              ) : (
                <>
                  <label className="memory-edit-scope">
                    <span>{t("保存到")}</span>
                    <select
                      aria-label={t("保存到")}
                      value={targetScopeKey}
                      disabled={busy || offline}
                      onChange={(event) => setTargetScopeKey(event.currentTarget.value)}
                    >
                      {scopeOptions.map((option) => (
                        <option key={option.key} value={option.key}>
                          {option.shortLabel ?? option.label}
                        </option>
                      ))}
                    </select>
                  </label>
                  {scopedMemories.length > 0 ? (
                    <button
                      type="button"
                      className="ghost-button"
                      disabled={busy}
                      onClick={cancelNewNote}
                    >
                      {t("取消")}
                    </button>
                  ) : null}
                </>
              )}
              <button
                type="button"
                className="primary-button"
                disabled={!canSave}
                data-tooltip={offline ? t("连接恢复后可用") : undefined}
                onClick={() => void saveCurrent()}
              >
                {activeMemory ? t(busy ? "处理中…" : "保存") : t(busy ? "处理中…" : "记下")}
              </button>
            </div>
          </div>
        </section>
      </div>
    </SettingsPage>
  );
}
