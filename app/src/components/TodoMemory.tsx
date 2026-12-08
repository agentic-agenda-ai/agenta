import { ArrowUpRight } from "lucide-react";
import { useRef, useState } from "react";
import type { Memory, MemoryScope, Session, Todo } from "../protocol";
import { useApp } from "../state";
import { useConversationDraft } from "../lib/conversation-drafts";
import { dateTime } from "../lib/format";
import { t } from "../lib/i18n";

/**
 * Conclusions that outlive a single conversation across Todo, Agent, and Group scopes.
 * Maintained by the user here; Agents read them in initial session context and via `recall`.
 */
export function TodoMemory({ todo, onOpenSession }: {
  todo: Todo;
  onOpenSession: (session: Session, focusId: string) => void;
}) {
  const { bootstrap, connection, rpc, toast } = useApp();
  const { draft, setDraft, clearDraft, ready, error } = useConversationDraft(`todo-memory:${todo.id}`);
  const changing = useRef(false);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string>();
  const [targetScope, setTargetScope] = useState<MemoryScope>("todo");

  const memories = (bootstrap?.memories ?? []).filter(
    (memory) => memory.scope === "todo" && memory.scopeId === todo.id,
  );
  const group = bootstrap?.groups.find((entry) => entry.id === todo.groupId);
  const groupMemories = group
    ? (bootstrap?.memories ?? []).filter(
        (memory) => memory.scope === "group" && memory.scopeId === group.id,
      )
    : [];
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
  const agentMemories = agent
    ? (bootstrap?.memories ?? []).filter(
        (memory) => memory.scope === "agent" && memory.scopeId === agent.id,
      )
    : [];

  const activeScope: MemoryScope =
    targetScope === "group" && !group ? "todo" :
    targetScope === "agent" && !agent ? "todo" : targetScope;
  const closed = todo.status === "done" || todo.status === "archived";
  const offline = connection !== "online";

  const content = draft.text.trim();
  // Match the daemon's Unicode scalar limit before it silently truncates.
  const tooLong = Array.from(content).length > 2000;

  async function add() {
    if (!content || tooLong || !ready || changing.current || closed || offline) return;
    const scopeId = activeScope === "agent" ? agent?.id : activeScope === "group" ? group?.id : todo.id;
    if (!scopeId) return;
    changing.current = true;
    setBusy(true);
    setFailure(undefined);
    try {
      await rpc("memory.add", { scope: activeScope, scopeId, content });
      clearDraft(draft);
      toast(t("已记下"), "success");
    } catch (error) {
      setFailure(error instanceof Error ? t(error.message) : t("保存失败"));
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

  function memoryRow(memory: Memory, canDelete = false) {
    const anchor = `todo-memory-${memory.id}`;
    const session = memory.sourceSessionId
      ? bootstrap?.sessions.find((entry) => entry.id === memory.sourceSessionId) : undefined;
    const sourceAgent = session
      ? bootstrap?.agents.find((entry) => entry.id === session.agentId)
      : undefined;
    return (
      <div key={memory.id} id={anchor} tabIndex={-1} className="memory-row">
        <div className="memory-copy">
          <span>{memory.content}</span>
          <div className="todo-memory-source">
            {memory.sourceSessionId ? (
              <span className="memory-origin-badge agent">
                {sourceAgent ? t("Agent 记录 · {0}", sourceAgent.name) : t("Agent 记录")}
              </span>
            ) : (
              <span className="memory-origin-badge manual">{t("手动记录")}</span>
            )}
            <span className="settings-row-meta">{dateTime(memory.updatedAt)}</span>
            {session ? (
              <button type="button" className="memory-source-link" onClick={() => onOpenSession(session, anchor)}>
                <span>{t("查看来源会话")}</span>
                <ArrowUpRight size={13} aria-hidden="true" />
              </button>
            ) : memory.sourceSessionId ? <span className="settings-row-meta">{t("来源会话不可用")}</span> : null}
          </div>
        </div>
        {canDelete ? (
          <button type="button" className="settings-entity-delete" disabled={busy || offline}
            title={offline ? t("连接恢复后可用") : undefined} onClick={() => void remove(memory)}>
            {t("删除")}
          </button>
        ) : null}
      </div>
    );
  }

  return (
    <section aria-label={t("记忆")}>
      <div className="settings-section-heading">
        <h2 className="settings-section-title">{t("记忆")}</h2>
        <span className="settings-row-meta">{t("三层作用域：本 Todo · Agent 个人 · 小组共享")}</span>
      </div>
      {!closed ? (
        <>
          <div className="memory-scope-tabs" role="group" aria-label={t("写入层级")}>
            <span className="settings-row-meta">{t("保存到")}</span>
            <button
              type="button"
              className={`choice-pill${activeScope === "todo" ? " active" : ""}`}
              aria-pressed={activeScope === "todo"}
              onClick={() => setTargetScope("todo")}
            >
              {t("本 Todo")}
            </button>
            {agent ? (
              <button
                type="button"
                className={`choice-pill${activeScope === "agent" ? " active" : ""}`}
                aria-pressed={activeScope === "agent"}
                onClick={() => setTargetScope("agent")}
              >
                {t("Agent 个人 · {0}", agent.name)}
              </button>
            ) : null}
            {group ? (
              <button
                type="button"
                className={`choice-pill${activeScope === "group" ? " active" : ""}`}
                aria-pressed={activeScope === "group"}
                onClick={() => setTargetScope("group")}
              >
                {t("小组共享 · {0}", group.name)}
              </button>
            ) : null}
          </div>
          <form className="memory-composer" onSubmit={(event) => { event.preventDefault(); void add(); }}>
            <textarea
              aria-label={t("记一条结论")}
              value={draft.text}
              rows={2}
              aria-invalid={tooLong}
              aria-describedby={tooLong ? "todo-memory-length" : undefined}
              placeholder={
                activeScope === "agent" && agent
                  ? t("记给 {0} 的跨任务个人记忆，例如「排查问题不需要使用某类开发技能」", agent.name)
                  : activeScope === "group" && group
                    ? t("记给小组「{0}」共享的工作规范或经验", group.name)
                    : t("记一条结论，例如「CI 只在 Linux 上失败，因为路径大小写」")
              }
              onChange={(event) => setDraft({ text: event.target.value })}
            />
            <button type="submit" className="primary-button" disabled={busy || !ready || offline || !content || tooLong}
              title={offline ? t("连接恢复后可用") : undefined}>
              {t(busy ? "处理中…" : "记下")}
            </button>
          </form>
        </>
      ) : null}
      {tooLong && !closed ? <p id="todo-memory-length" className="todo-inline-error" role="alert">
        {t("记忆最多可保存 {0} 个字符。", 2000)}
      </p> : null}
      {failure || error ? <p className="todo-inline-error" role="alert">{failure ?? error?.message}</p> : null}

      <div className="memory-layer-section">
        <div className="memory-layer-head">
          <h3>{t("本 Todo 记忆 · {0}", String(memories.length))}</h3>
          <span className="settings-row-meta">{t("仅对当前 Todo 生效 · 由你手动维护，Agent 只读读取")}</span>
        </div>
        <div className="settings-panel">
          {memories.length === 0 ? (
            <p className="settings-empty">{t("还没有记忆。在这里手动记下的背景与结论会自动带给后续会话。")}</p>
          ) : (
            memories.map((memory) => memoryRow(memory, todo.status !== "archived"))
          )}
        </div>
      </div>

      {agent ? (
        <div className="memory-layer-section">
          <div className="memory-layer-head">
            <h3>{t("Agent 个人记忆（{0}）· {1}", agent.name, String(agentMemories.length))}</h3>
            <span className="settings-row-meta">{t("跨所有 Todo 自动带给该 Agent")}</span>
          </div>
          <div className="settings-panel">
            {agentMemories.length === 0 ? (
              <p className="settings-empty">{t("还没有个人记忆。该 Agent 在不同 Todo 间可复用的习惯与约束会显示在这里。")}</p>
            ) : (
              agentMemories.map((memory) => memoryRow(memory, todo.status !== "archived"))
            )}
          </div>
        </div>
      ) : null}

      {group ? (
        <div className="memory-layer-section">
          <div className="memory-layer-head">
            <h3>{t("小组共享记忆（{0}）· {1}", group.name, String(groupMemories.length))}</h3>
            <span className="settings-row-meta">{t("同组所有成员可见")}</span>
          </div>
          <div className="settings-panel">
            {groupMemories.length === 0 ? (
              <p className="settings-empty">{t("还没有小组记忆。小组成员共享的规范与结论会显示在这里。")}</p>
            ) : (
              groupMemories.map((memory) => memoryRow(memory, todo.status !== "archived"))
            )}
          </div>
        </div>
      ) : (
        <p className="settings-row-meta memory-layer-note">
          {t("当前 Todo 未分配小组（单 Agent 执行），启动会话时仅加载本 Todo 与 Agent 个人记忆。")}
        </p>
      )}
    </section>
  );
}
