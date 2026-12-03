import { useState } from "react";
import type { PendingAction, ResolveActionParams, Session, Todo } from "../protocol";
import { useApp } from "../state";
import { dateTime } from "../lib/format";
import { t } from "../lib/i18n";

function actionLabel(action: PendingAction): string {
  switch (action.action.kind) {
    case "todoComplete":
      return t("待验收");
    case "larkReply":
      return t("回复飞书");
    case "githubComment":
      return t("评论 GitHub PR");
  }
}

export function todoActionCardId(id: string) {
  return `todo-action-${id}`;
}

export function TodoApprovals({ todo, showHistory, sessions, onOpenSession, onResolve }: {
  todo: Todo;
  showHistory: boolean;
  sessions: Session[];
  onOpenSession: (session: Session) => void;
  onResolve: (action: PendingAction, params: ResolveActionParams) => Promise<PendingAction>;
}) {
  const { bootstrap, toast } = useApp();
  const [busy, setBusy] = useState<string | null>(null);
  const [returnDraft, setReturnDraft] = useState<{ id: string; text: string }>();
  const actions = (bootstrap?.pendingActions ?? []).filter((action) => action.todoId === todo.id);
  const pending = todo.status === "done" || todo.status === "archived" ? []
    : actions.filter((action) => action.status === "pending").sort((a, b) =>
      Number(a.action.kind === "todoComplete") - Number(b.action.kind === "todoComplete") ||
      Date.parse(a.createdAt) - Date.parse(b.createdAt));
  const resolved = actions
    .filter((action) => action.status !== "pending")
    .sort((a, b) => Date.parse(b.resolvedAt ?? b.createdAt) - Date.parse(a.resolvedAt ?? a.createdAt));
  const accepted = todo.status === "done"
    ? resolved.find((action) => action.action.kind === "todoComplete" && action.status === "approved")
    : undefined;
  const history = showHistory ? resolved.filter((action) => action !== accepted).slice(0, 3) : [];
  if (pending.length === 0 && !accepted && history.length === 0) return null;

  async function decide(action: PendingAction, decision: "approve" | "reject", feedback?: string) {
    if (busy) return;
    setBusy(action.id);
    try {
      const result = await onResolve(action, { id: action.id, decision, feedback });
      setReturnDraft(undefined);
      toast(result.result ?? t("已处理"), result.status === "failed" ? "warning" : "success");
    } catch {
      // rpc already surfaced the error.
    } finally {
      setBusy(null);
    }
  }

  function sourceLink(action: PendingAction) {
    const session = sessions.find((entry) => entry.id === action.sessionId);
    return session ? (
      <button type="button" className="ghost-button" onClick={() => onOpenSession(session)}>
        {t("查看提交会话")}
      </button>
    ) : null;
  }

  return (
    <section className="todo-approvals" aria-label={t("审批与验收")}>
      {pending.map((action) => {
        const review = action.action.kind === "todoComplete";
        const feedback = returnDraft?.id === action.id ? returnDraft.text : undefined;
        return (
          <div key={action.id} id={todoActionCardId(action.id)} tabIndex={-1} className="approval-card">
            <div className="approval-card-head">
              <strong>{action.title}</strong>
              <span className="approval-kind">{actionLabel(action)}</span>
            </div>
            {review ? (
              <dl className="todo-review-evidence">
                {todo.doneWhen ? <><dt>{t("完成标准")}</dt><dd>{todo.doneWhen}</dd></> : null}
                <dt>{t("交付说明")}</dt>
                <dd>{action.detail}</dd>
              </dl>
            ) : <p className="approval-detail">{action.detail}</p>}
            {action.action.kind === "larkReply" ? (
              <blockquote className="approval-payload">{action.action.text}</blockquote>
            ) : null}
            {action.action.kind === "githubComment" ? (
              <>
                <div className="approval-target">{action.action.url}</div>
                <blockquote className="approval-payload">{action.action.body}</blockquote>
              </>
            ) : null}
            {feedback !== undefined ? (
              <form className="todo-review-return" onSubmit={(event) => {
                event.preventDefault();
                if (feedback.trim()) void decide(action, "reject", feedback.trim());
              }}>
                <label className="field-label" htmlFor={`feedback-${action.id}`}>{t("需要补充或修正什么？")}</label>
                <textarea id={`feedback-${action.id}`} className="textarea" autoFocus
                  rows={2} required maxLength={4000} value={feedback} disabled={busy !== null}
                  onChange={(event) => setReturnDraft({ id: action.id, text: event.target.value })} />
                <div className="approval-actions">
                  <button type="button" className="ghost-button" disabled={busy !== null}
                    onClick={() => setReturnDraft(undefined)}>{t("取消")}</button>
                  <button type="submit" className="primary-button" disabled={!feedback.trim() || busy !== null}>
                    {t("退回给 Agent")}
                  </button>
                </div>
              </form>
            ) : (
              <div className="approval-actions">
                <span className="settings-row-meta">
                  {t(review ? "提交于 {0}" : "等待你的批准 · {0}", dateTime(action.createdAt))}
                </span>
                {review ? sourceLink(action) : null}
                <button type="button" className="ghost-button" disabled={busy !== null}
                  onClick={() => {
                    if (review) setReturnDraft({ id: action.id, text: "" });
                    else void decide(action, "reject");
                  }}>
                  {t(review ? "退回修改" : "拒绝")}
                </button>
                <button type="button" className="primary-button" disabled={busy !== null}
                  onClick={() => void decide(action, "approve")}>
                  {t(review ? "验收完成" : "批准并执行")}
                </button>
              </div>
            )}
          </div>
        );
      })}
      {accepted ? (
        <details className="approval-history" open={showHistory || undefined}>
          <summary>{t("验收记录")} · {accepted.title}</summary>
          <p className="approval-detail">{accepted.detail}</p>
          <div className="approval-actions">
            <span className="settings-row-meta">{dateTime(accepted.resolvedAt ?? accepted.createdAt)}</span>
            {sourceLink(accepted)}
          </div>
        </details>
      ) : null}
      {history.length > 0 ? (
        <details className="approval-history">
          <summary>{t("已处理的请求 · {0}", String(history.length))}</summary>
          {history.map((action) => (
            <section key={action.id}>
              <div className="approval-resolved">
                <span>{action.title}</span>
                <span className="settings-row-meta">
                  {t(action.status === "approved" ? "已批准" :
                    action.status === "rejected" ? action.action.kind === "todoComplete" ? "已退回" : "已拒绝" : "执行失败")}
                </span>
              </div>
              {action.action.kind === "todoComplete" ? <p className="approval-detail">{action.detail}</p> : null}
              {action.result ? <p className="approval-detail">{action.result}</p> : null}
            </section>
          ))}
        </details>
      ) : null}
    </section>
  );
}
