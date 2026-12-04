import { useRef, useState } from "react";
import type { Memory, Session, Todo } from "../protocol";
import { useApp } from "../state";
import { useConversationDraft } from "../lib/conversation-drafts";
import { dateTime } from "../lib/format";
import { t } from "../lib/i18n";

/**
 * Conclusions that outlive a single conversation. The Agent writes these
 * through its MCP tools; a person can correct or remove them here.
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
  const memories = (bootstrap?.memories ?? []).filter(
    (memory) => memory.scope === "todo" && memory.scopeId === todo.id,
  );
  const group = bootstrap?.groups.find((entry) => entry.id === todo.groupId);
  const groupMemories = group
    ? (bootstrap?.memories ?? []).filter(
        (memory) => memory.scope === "group" && memory.scopeId === group.id,
      )
    : [];
  const closed = todo.status === "done" || todo.status === "archived";
  const offline = connection !== "online";

  const content = draft.text.trim();
  // Match the daemon's Unicode scalar limit before it silently truncates.
  const tooLong = Array.from(content).length > 2000;

  async function add() {
    if (!content || tooLong || !ready || changing.current || closed || offline) return;
    changing.current = true;
    setBusy(true);
    setFailure(undefined);
    try {
      await rpc("memory.add", { scope: "todo", scopeId: todo.id, content });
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
    return (
      <div key={memory.id} id={anchor} tabIndex={-1} className="memory-row">
        <div className="memory-copy">
          <span>{memory.content}</span>
          <div className="todo-memory-source">
            <span className="settings-row-meta">{dateTime(memory.updatedAt)}</span>
            {session ? (
              <button type="button" className="ghost-button" onClick={() => onOpenSession(session, anchor)}>
                {t("查看来源会话")}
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
        <span className="settings-row-meta">{t("跨会话保留的结论")}</span>
      </div>
      {!closed ? (
        <form className="memory-composer" onSubmit={(event) => { event.preventDefault(); void add(); }}>
          <textarea
            aria-label={t("记一条结论")}
            value={draft.text}
            rows={2}
            aria-invalid={tooLong}
            aria-describedby={tooLong ? "todo-memory-length" : undefined}
            placeholder={t("记一条结论，例如「CI 只在 Linux 上失败，因为路径大小写」")}
            onChange={(event) => setDraft({ text: event.target.value })}
          />
          <button type="submit" className="primary-button" disabled={busy || !ready || offline || !content || tooLong}
            title={offline ? t("连接恢复后可用") : undefined}>
            {t(busy ? "处理中…" : "记下")}
          </button>
        </form>
      ) : null}
      {tooLong && !closed ? <p id="todo-memory-length" className="todo-inline-error" role="alert">
        {t("记忆最多可保存 {0} 个字符。", 2000)}
      </p> : null}
      {failure || error ? <p className="todo-inline-error" role="alert">{failure ?? error?.message}</p> : null}
      <div className="settings-panel">
        {memories.length === 0 ? (
          <p className="settings-empty">{t("还没有记忆。Agent 会在推进过程中写入结论。")}</p>
        ) : (
          memories.map((memory) => memoryRow(memory, todo.status !== "archived"))
        )}
      </div>
      {groupMemories.length > 0 ? (
        <details className="memory-group">
          <summary>{t("小组共享经验 · {0}", String(groupMemories.length))}</summary>
          <div className="settings-panel">
            {groupMemories.map((memory) => memoryRow(memory))}
          </div>
        </details>
      ) : null}
    </section>
  );
}
