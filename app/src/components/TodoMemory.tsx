import { useState } from "react";
import type { Memory, Todo } from "../protocol";
import { useApp } from "../state";
import { dateTime } from "../lib/format";
import { t } from "../lib/i18n";

/**
 * Conclusions that outlive a single conversation. The Agent writes these
 * through its MCP tools; a person can correct or remove them here.
 */
export function TodoMemory({ todo }: { todo: Todo }) {
  const { bootstrap, rpc, toast } = useApp();
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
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

  async function add() {
    const content = draft.trim();
    if (!content || busy) return;
    setBusy(true);
    try {
      await rpc("memory.add", { scope: "todo", scopeId: todo.id, content });
      setDraft("");
      toast(t("已记下"), "success");
    } catch {
      // rpc already surfaced the error.
    } finally {
      setBusy(false);
    }
  }

  async function remove(memory: Memory) {
    if (busy || !window.confirm(t("删除这条记忆？"))) return;
    setBusy(true);
    try {
      await rpc("memory.delete", { id: memory.id });
    } catch {
      // rpc already surfaced the error.
    } finally {
      setBusy(false);
    }
  }

  return (
    <section aria-label={t("记忆")}>
      <div className="settings-section-heading">
        <h2 className="settings-section-title">{t("记忆")}</h2>
        <span className="settings-row-meta">{t("跨会话保留的结论")}</span>
      </div>
      {!closed ? (
        <div className="memory-composer">
          <textarea
            value={draft}
            rows={2}
            placeholder={t("记一条结论，例如「CI 只在 Linux 上失败，因为路径大小写」")}
            onChange={(event) => setDraft(event.target.value)}
          />
          <button type="button" className="primary-button" disabled={busy || !draft.trim()} onClick={() => void add()}>
            {t("记下")}
          </button>
        </div>
      ) : null}
      <div className="settings-panel">
        {memories.length === 0 ? (
          <p className="settings-empty">{t("还没有记忆。Agent 会在推进过程中写入结论。")}</p>
        ) : (
          memories.map((memory) => (
            <div key={memory.id} className="memory-row">
              <div className="memory-copy">
                <span>{memory.content}</span>
                <span className="settings-row-meta">
                  {dateTime(memory.updatedAt)}
                  {memory.sourceSessionId ? ` · ${t("来自会话")}` : ""}
                </span>
              </div>
              <button
                type="button"
                className="settings-entity-delete"
                disabled={busy}
                onClick={() => void remove(memory)}
              >
                {t("删除")}
              </button>
            </div>
          ))
        )}
      </div>
      {groupMemories.length > 0 ? (
        <details className="memory-group">
          <summary>{t("小组共享经验 · {0}", String(groupMemories.length))}</summary>
          <div className="settings-panel">
            {groupMemories.map((memory) => (
              <div key={memory.id} className="memory-row">
                <div className="memory-copy">
                  <span>{memory.content}</span>
                  <span className="settings-row-meta">{dateTime(memory.updatedAt)}</span>
                </div>
              </div>
            ))}
          </div>
        </details>
      ) : null}
    </section>
  );
}
