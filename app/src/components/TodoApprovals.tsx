import { useState } from "react";
import type { PendingAction, Todo } from "../protocol";
import { useApp } from "../state";
import { dateTime } from "../lib/format";
import { t } from "../lib/i18n";

function actionLabel(action: PendingAction): string {
  switch (action.action.kind) {
    case "todoComplete":
      return t("标记 Todo 完成");
    case "larkReply":
      return t("回复飞书");
    case "githubComment":
      return t("评论 GitHub PR");
  }
}

/**
 * Durable approvals. Unlike a runtime approval, these survive a daemon
 * restart, so the card is shown for the Todo rather than inside one session.
 */
export function TodoApprovals({ todo }: { todo: Todo }) {
  const { bootstrap, rpc, toast } = useApp();
  const [busy, setBusy] = useState<string | null>(null);
  const actions = (bootstrap?.pendingActions ?? []).filter((action) => action.todoId === todo.id);
  const pending = actions.filter((action) => action.status === "pending");
  const resolved = actions
    .filter((action) => action.status !== "pending")
    .sort((a, b) => Date.parse(b.resolvedAt ?? b.createdAt) - Date.parse(a.resolvedAt ?? a.createdAt))
    .slice(0, 3);
  if (pending.length === 0 && resolved.length === 0) return null;

  async function decide(action: PendingAction, decision: "approve" | "reject") {
    if (busy) return;
    setBusy(action.id);
    try {
      const result = await rpc<PendingAction>("approval.resolve", { id: action.id, decision });
      toast(result.result ?? t("已处理"), result.status === "failed" ? "warning" : "success");
    } catch {
      // rpc already surfaced the error.
    } finally {
      setBusy(null);
    }
  }

  return (
    <section className="todo-approvals" aria-label={t("待批准")}>
      {pending.map((action) => (
        <div key={action.id} className="approval-card">
          <div className="approval-card-head">
            <strong>{action.title}</strong>
            <span className="approval-kind">{actionLabel(action)}</span>
          </div>
          <p className="approval-detail">{action.detail}</p>
          {action.action.kind === "larkReply" ? (
            <blockquote className="approval-payload">{action.action.text}</blockquote>
          ) : null}
          {action.action.kind === "githubComment" ? (
            <>
              <div className="approval-target">{action.action.url}</div>
              <blockquote className="approval-payload">{action.action.body}</blockquote>
            </>
          ) : null}
          <div className="approval-actions">
            <span className="settings-row-meta">{t("等待你的批准 · {0}", dateTime(action.createdAt))}</span>
            <button
              type="button"
              className="ghost-button"
              disabled={busy !== null}
              onClick={() => void decide(action, "reject")}
            >
              {t("拒绝")}
            </button>
            <button
              type="button"
              className="primary-button"
              disabled={busy !== null}
              onClick={() => void decide(action, "approve")}
            >
              {t("批准并执行")}
            </button>
          </div>
        </div>
      ))}
      {resolved.length > 0 ? (
        <details className="approval-history">
          <summary>{t("已处理的批准 · {0}", String(resolved.length))}</summary>
          {resolved.map((action) => (
            <div key={action.id} className="approval-resolved">
              <span>{action.title}</span>
              <span className="settings-row-meta">
                {t(
                  action.status === "approved"
                    ? "已批准"
                    : action.status === "rejected"
                      ? "已拒绝"
                      : "执行失败",
                )}
                {action.result ? ` · ${action.result}` : ""}
              </span>
            </div>
          ))}
        </details>
      ) : null}
    </section>
  );
}
