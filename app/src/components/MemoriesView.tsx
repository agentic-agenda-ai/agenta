import { BotIcon, GlobeIcon, PlusIcon, UsersIcon } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import type { Memory, MemoryScope, UpdateMemoryParams } from "../protocol";
import { useApp } from "../state";
import { copyTextWithFeedback } from "../lib/clipboard";
import { dateTime } from "../lib/format";
import { t } from "../lib/i18n";
import { ToggleSwitch } from "./ChoiceControls";
import {
  MEMORY_MAX_CHARS,
  memoryCharLength,
  memoryHeadline,
  memoryScopeKey,
  type MemoryScopeOption,
} from "./MemoryEditor";
import { MemoryRichEditor } from "./MemoryRichEditor";
import { SettingsPage } from "./SettingsPage";

function sortLatest(list: readonly Memory[]): Memory[] {
  return [...list].sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
}

export function MemoriesView() {
  const { bootstrap, connection, rpc, refresh, toast } = useApp();
  const agents = bootstrap?.agents ?? [];
  const groups = bootstrap?.groups ?? [];
  const memories = bootstrap?.memories ?? [];

  const [selectedTreeKey, setSelectedTreeKey] = useState<string>("global:global");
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

  const scopeOptions = useMemo<MemoryScopeOption[]>(() => [
    { key: "global:global", scope: "global", scopeId: "global", label: t("全局公共"), shortLabel: t("全局公共") },
    ...groups.map((group) => ({
      key: memoryScopeKey("group", group.id),
      scope: "group" as const,
      scopeId: group.id,
      label: t("小组共享 · {0}", group.name),
      shortLabel: t("小组 · {0}", group.name),
    })),
    ...agents.map((agent) => ({
      key: memoryScopeKey("agent", agent.id),
      scope: "agent" as const,
      scopeId: agent.id,
      label: t("Agent 个人 · {0}", agent.name),
      shortLabel: t("Agent · {0}", agent.name),
    })),
  ], [agents, groups]);

  const activeScopeOption =
    scopeOptions.find((option) => option.key === selectedTreeKey) ?? scopeOptions[0];

  const normalizedQuery = search.trim().toLocaleLowerCase();

  const countsByKey = useMemo(() => {
    const counts = new Map<string, number>();
    for (const memory of memories) {
      if (memory.scope === "todo") continue;
      if (normalizedQuery && !memory.content.toLocaleLowerCase().includes(normalizedQuery)) continue;
      const key = memoryScopeKey(memory.scope, memory.scopeId);
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return counts;
  }, [memories, normalizedQuery]);

  const scopedMemories = useMemo(() => {
    const scoped = memories.filter((entry) => {
      if (entry.scope === "todo") return false;
      return memoryScopeKey(entry.scope, entry.scopeId) === activeScopeOption.key;
    });
    const filtered = normalizedQuery
      ? scoped.filter((entry) => entry.content.toLocaleLowerCase().includes(normalizedQuery))
      : scoped;
    return sortLatest(filtered);
  }, [activeScopeOption.key, memories, normalizedQuery]);

  const activeMemory = useMemo(() => {
    if (selectedNoteId === "new") return undefined;
    if (selectedNoteId) {
      const found = scopedMemories.find((entry) => entry.id === selectedNoteId);
      if (found) return found;
    }
    return scopedMemories[0];
  }, [scopedMemories, selectedNoteId]);

  const currentScopeKey = activeMemory
    ? memoryScopeKey(activeMemory.scope, activeMemory.scopeId)
    : activeScopeOption.key;
  const activeKey = activeMemory ? activeMemory.id : `new:${activeScopeOption.key}`;
  const isDirty = activeMemory
    ? editorText !== baseline.content || targetScopeKey !== baseline.scopeKey
    : editorText.trim() !== "";

  useEffect(() => {
    const nextContent = activeMemory?.content ?? "";
    const nextScopeKey = activeMemory ? memoryScopeKey(activeMemory.scope, activeMemory.scopeId) : activeScopeOption.key;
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
  }, [activeKey, activeMemory, activeScopeOption.key, baseline.content, baseline.noteKey, baseline.scopeKey, isDirty]);

  function confirmDiscard(): boolean {
    if (!isDirty) return true;
    return window.confirm(t("当前记忆有未保存修改，确定放弃并切换？"));
  }

  function selectTreeNode(key: string) {
    if (key === activeScopeOption.key && selectedNoteId !== "new") return;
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
    setTargetScopeKey(activeScopeOption.key);
    setBaseline({ noteKey: `new:${activeScopeOption.key}`, content: "", scopeKey: activeScopeOption.key });
    setFailure(undefined);
  }

  function cancelNewNote() {
    if (!confirmDiscard()) return;
    setSelectedNoteId(null);
    setFailure(undefined);
  }

  const inheritingCount = agents.filter((agent) => agent.inheritGlobalMemory !== false).length;
  const activeAgent = activeScopeOption.scope === "agent"
    ? agents.find((agent) => agent.id === activeScopeOption.scopeId)
    : undefined;
  const activeGroup = activeScopeOption.scope === "group"
    ? groups.find((group) => group.id === activeScopeOption.scopeId)
    : undefined;

  const trimmed = editorText.trim();
  const charCount = memoryCharLength(editorText);
  const tooLong = charCount > MEMORY_MAX_CHARS;
  const targetOption = scopeOptions.find((option) => option.key === targetScopeKey) ?? activeScopeOption;
  const scopeChanged = Boolean(activeMemory && targetOption.key !== currentScopeKey);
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
          ...(scopeChanged ? { scope: targetOption.scope, scopeId: targetOption.scopeId } : {}),
        };
        await rpc("memory.update", params);
        setBaseline({
          noteKey: activeMemory.id,
          content: editorText,
          scopeKey: targetOption.key,
        });
        if (scopeChanged) {
          setSelectedTreeKey(targetOption.key);
          setSelectedNoteId(activeMemory.id);
        }
        toast(t("已更新记忆"), "success");
      } else {
        const created = await rpc<Memory>("memory.add", {
          scope: activeScopeOption.scope,
          scopeId: activeScopeOption.scopeId,
          content: trimmed,
        });
        setBaseline({
          noteKey: created.id,
          content: created.content,
          scopeKey: memoryScopeKey(created.scope, created.scopeId),
        });
        setEditorText(created.content);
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

  const placeholder = activeScopeOption.scope === "global"
    ? t("记给所有继承全局记忆的 Agent 共享的基础设施、路径或长期约定（支持 Markdown 所见即所得）")
    : activeScopeOption.scope === "agent"
      ? t("记给「{0}」的个人偏好或跨任务规则（支持 Markdown 所见即所得）", activeAgent?.name ?? "")
      : t("记给「{0}」小组成员共享的工作规范与结论（支持 Markdown 所见即所得）", activeGroup?.name ?? "");

  const totalCountInActiveScope = memories.filter(
    (entry) => entry.scope !== "todo" && memoryScopeKey(entry.scope, entry.scopeId) === activeScopeOption.key,
  ).length;

  return (
    <SettingsPage
      wide
      title={t("记忆")}
      subtitle={t("左树选择层级，右侧所见即所得直接编辑；支持全局共享、小组共享与 Agent 个人继承控制。")}
      action={
        <input
          type="search"
          className="memories-search-input"
          aria-label={t("筛选记忆")}
          placeholder={t("按关键词筛选记忆…")}
          value={search}
          onChange={(event) => setSearch(event.currentTarget.value)}
        />
      }
    >
      <div className="memory-workspace-split">
        <aside className="memory-tree-pane" aria-label={t("记忆层级目录")}>
          <div className="memory-tree-section">
            <div className="memory-tree-heading">{t("全局")}</div>
            <button
              type="button"
              className="memory-tree-item"
              data-active={activeScopeOption.key === "global:global" || undefined}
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
                    data-active={activeScopeOption.key === key || undefined}
                    onClick={() => selectTreeNode(key)}
                  >
                    <UsersIcon size={14} className="memory-tree-icon" aria-hidden="true" />
                    <span className="memory-tree-label" title={group.name}>{group.name}</span>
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
                  <div
                    key={agent.id}
                    className="memory-tree-agent-row"
                    data-active={activeScopeOption.key === key || undefined}
                    title={inherits ? t("已继承全局公共记忆（右侧开关可关闭）") : t("未继承全局公共记忆（右侧开关可开启）")}
                  >
                    <button
                      type="button"
                      className="memory-tree-item memory-tree-agent-btn"
                      data-active={activeScopeOption.key === key || undefined}
                      onClick={() => selectTreeNode(key)}
                    >
                      <BotIcon size={14} className="memory-tree-icon" aria-hidden="true" />
                      <span className="memory-tree-label" title={agent.name}>{agent.name}</span>
                      <span className="memory-tree-count">{countsByKey.get(key) ?? 0}</span>
                    </button>
                    <ToggleSwitch
                      checked={inherits}
                      disabled={busy || offline}
                      aria-label={t("为 {0} 继承全局公共记忆", agent.name)}
                      onChange={(next) => void toggleAgentGlobalInheritance(agent.id, next)}
                    />
                  </div>
                );
              })}
            </div>
          ) : null}
        </aside>

        <section className="memory-editor-pane" aria-label={activeScopeOption.label}>
          <div className="memories-target-bar">
            <div className="memory-pane-heading">
              <strong>{activeScopeOption.label}</strong>
              <span className="settings-row-meta">
                {activeScopeOption.scope === "global"
                  ? t("当前已对 {0}/{1} 个 Agent 生效（可在左侧开关单独控制）", String(inheritingCount), String(agents.length))
                  : activeAgent
                    ? activeAgent.inheritGlobalMemory !== false
                      ? t("跨所有 Todo 自动注入 · 已继承全局公共记忆")
                      : t("跨所有 Todo 自动注入 · 已关闭继承全局公共记忆")
                    : t("同组所有成员启动与 recall 时可见")}
              </span>
            </div>
            <button
              type="button"
              className="ghost-button"
              disabled={busy || offline}
              onClick={startNewNote}
            >
              <PlusIcon size={13} aria-hidden="true" />
              <span>{t("新建条目")}</span>
            </button>
          </div>

          {scopedMemories.length > 1 || (scopedMemories.length >= 1 && selectedNoteId === "new") ? (
            <div className="memory-note-strip" role="tablist" aria-label={t("当前层级条目")}>
              {scopedMemories.map((memory) => {
                const selected = activeMemory?.id === memory.id;
                return (
                  <button
                    key={memory.id}
                    type="button"
                    role="tab"
                    aria-selected={selected}
                    className={`choice-pill${selected ? " active" : ""}`}
                    onClick={() => selectNote(memory.id)}
                  >
                    {memoryHeadline(memory.content)}
                  </button>
                );
              })}
              {selectedNoteId === "new" ? (
                <button
                  type="button"
                  role="tab"
                  aria-selected={true}
                  className="choice-pill active"
                >
                  {t("新条目草稿")}
                </button>
              ) : null}
            </div>
          ) : null}

          {normalizedQuery && scopedMemories.length === 0 && totalCountInActiveScope > 0 && selectedNoteId !== "new" ? (
            <p className="settings-row-meta memory-filter-hint">
              {t("当前关键词下该层级暂无匹配条目，可清空筛选或在下方直接新建。")}
            </p>
          ) : null}

          <MemoryRichEditor
            value={editorText}
            placeholder={placeholder}
            ariaLabel={activeScopeOption.label}
            disabled={busy || offline}
            invalid={tooLong}
            describedBy={tooLong ? "settings-memory-length" : undefined}
            minHeight={300}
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
                    title={offline ? t("连接恢复后可用") : undefined}
                    onClick={() => void removeCurrent()}
                  >
                    {t("删除")}
                  </button>
                </>
              ) : scopedMemories.length > 0 ? (
                <button
                  type="button"
                  className="ghost-button"
                  disabled={busy}
                  onClick={cancelNewNote}
                >
                  {t("取消")}
                </button>
              ) : null}
              <button
                type="button"
                className="primary-button"
                disabled={!canSave}
                title={offline ? t("连接恢复后可用") : undefined}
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
