import { useMemo, useRef, useState } from "react";
import type { Memory, MemoryScope, Session, Todo, UpdateMemoryParams } from "../protocol";
import { useApp } from "../state";
import { useConversationDraft } from "../lib/conversation-drafts";
import { t } from "../lib/i18n";
import { MemoryCard, MemoryComposer, memoryScopeKey, type MemoryScopeOption } from "./MemoryEditor";

function sortLatest(list: readonly Memory[]): Memory[] {
  return [...list].sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
}

/**
 * Durable conclusions across Todo, Agent, Group, and Global scopes.
 * Maintained by the user here; Agents read them in initial session context and via `recall`.
 */
export function TodoMemory({ todo, onOpenSession }: {
  todo: Todo;
  onOpenSession: (session: Session, focusId: string) => void;
}) {
  const { bootstrap, connection, rpc, refresh, toast } = useApp();
  const { draft, setDraft, clearDraft, ready, error } = useConversationDraft(`todo-memory:${todo.id}`);
  const changing = useRef(false);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string>();
  const [targetScopeKey, setTargetScopeKey] = useState<string>(memoryScopeKey("todo", todo.id));

  const allMemories = bootstrap?.memories ?? [];
  const memories = useMemo(
    () => sortLatest(allMemories.filter((memory) => memory.scope === "todo" && memory.scopeId === todo.id)),
    [allMemories, todo.id],
  );
  const group = bootstrap?.groups.find((entry) => entry.id === todo.groupId);
  const groupMemories = useMemo(
    () => (group ? sortLatest(allMemories.filter((memory) => memory.scope === "group" && memory.scopeId === group.id)) : []),
    [allMemories, group],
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
    ? bootstrap?.agents.find((entry) => entry.id === effectiveAgentId)
    : undefined;
  const agentMemories = useMemo(
    () => (agent ? sortLatest(allMemories.filter((memory) => memory.scope === "agent" && memory.scopeId === agent.id)) : []),
    [allMemories, agent],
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
        label: t("Agent 个人 · {0}", agent.name),
      });
    }
    if (group) {
      list.push({
        key: memoryScopeKey("group", group.id),
        scope: "group",
        scopeId: group.id,
        label: t("小组共享 · {0}", group.name),
      });
    }
    return list;
  }, [agent, group, todo.id]);

  const activeTarget = scopeOptions.find((option) => option.key === targetScopeKey) ?? scopeOptions[0];
  const activeScope = activeTarget.scope;
  const closed = todo.status === "done" || todo.status === "archived";
  const offline = connection !== "online";
  const inheritsGlobal = agent ? agent.inheritGlobalMemory !== false : true;

  async function add() {
    const content = draft.text.trim();
    if (!content || !ready || changing.current || closed || offline) return;
    changing.current = true;
    setBusy(true);
    setFailure(undefined);
    try {
      await rpc("memory.add", {
        scope: activeTarget.scope,
        scopeId: activeTarget.scopeId,
        content,
      });
      clearDraft(draft);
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

  function renderMemoryList(items: readonly Memory[], emptyMessage: string) {
    if (items.length === 0) {
      return (
        <div className="settings-panel">
          <p className="settings-empty">{emptyMessage}</p>
        </div>
      );
    }
    return (
      <div className="memory-cards">
        {items.map((memory) => {
          const anchor = `todo-memory-${memory.id}`;
          const session = memory.sourceSessionId
            ? bootstrap?.sessions.find((entry) => entry.id === memory.sourceSessionId)
            : undefined;
          const sourceAgent = session
            ? bootstrap?.agents.find((entry) => entry.id === session.agentId)
            : undefined;
          const mutable = todo.status !== "archived";
          return (
            <MemoryCard
              key={memory.id}
              memory={memory}
              anchor={anchor}
              sourceSession={session}
              sourceAgent={sourceAgent}
              scopeOptions={scopeOptions}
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
        })}
      </div>
    );
  }

  return (
    <section aria-label={t("记忆")}>
      <div className="memory-section-header">
        <div className="memory-section-header-main">
          <h2 className="settings-section-title">{t("记忆")}</h2>
        </div>
        <span className="settings-row-meta">{t("四层作用域：本 Todo · Agent 个人 · 小组共享 · 全局公共")}</span>
      </div>

      {!closed ? (
        <MemoryComposer
          value={draft.text}
          scopeOptions={scopeOptions}
          selectedKey={activeTarget.key}
          onSelectScope={setTargetScopeKey}
          onChange={(text) => setDraft({ text })}
          onSubmit={add}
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

      <div className="memory-layer-section">
        <div className="memory-layer-head">
          <h3>{t("本 Todo 记忆 · {0}", String(memories.length))}</h3>
          <span className="settings-row-meta">{t("仅对当前 Todo 生效 · 由你手动维护，Agent 只读读取")}</span>
        </div>
        {renderMemoryList(
          memories,
          t("还没有记忆。在这里手动记下的背景与结论会自动带给后续会话。"),
        )}
      </div>

      {agent ? (
        <div className="memory-layer-section">
          <div className="memory-layer-head">
            <h3>{t("Agent 个人记忆（{0}）· {1}", agent.name, String(agentMemories.length))}</h3>
            <span className="settings-row-meta">{t("跨所有 Todo 自动带给该 Agent · 点编辑可转为全局公共")}</span>
          </div>
          {renderMemoryList(
            agentMemories,
            t("还没有个人记忆。该 Agent 在不同 Todo 间可复用的习惯与约束会显示在这里。"),
          )}
        </div>
      ) : null}

      {group ? (
        <div className="memory-layer-section">
          <div className="memory-layer-head">
            <h3>{t("小组共享记忆（{0}）· {1}", group.name, String(groupMemories.length))}</h3>
            <span className="settings-row-meta">{t("同组所有成员可见")}</span>
          </div>
          {renderMemoryList(
            groupMemories,
            t("还没有小组记忆。小组成员共享的规范与结论会显示在这里。"),
          )}
        </div>
      ) : (
        <p className="settings-row-meta memory-layer-note">
          {t("当前 Todo 未分配小组（单 Agent 执行），启动会话时仅加载本 Todo 与 Agent 个人记忆（及已开启继承的全局公共记忆）。")}
        </p>
      )}

      <div className="memory-layer-section" data-inactive={!inheritsGlobal || undefined}>
        <div className="memory-layer-head">
          <h3>{t("全局公共记忆 · {0}", String(globalMemories.length))}</h3>
          <span className="settings-row-meta">
            {agent && !inheritsGlobal
              ? t("当前 Agent（{0}）未继承此层", agent.name)
              : t("所有已开启继承的 Agent 共享，可在「设置 → 记忆」统一管理")}
          </span>
        </div>
        {agent && !inheritsGlobal ? (
          <div className="memory-layer-banner" role="note">
            <span>{t("当前 Agent（{0}）已关闭继承全局公共记忆，本 Todo 会话不会自动加载或检索以下条目。", agent.name)}</span>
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
        {renderMemoryList(
          globalMemories,
          t("还没有全局公共记忆。公共数据目录、机器约定等可保存在这里或直接从个人记忆迁移过来。"),
        )}
      </div>
    </section>
  );
}
