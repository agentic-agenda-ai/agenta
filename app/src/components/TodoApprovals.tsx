import { useEffect, useRef, useState } from "react";
import {
  Check, ChevronDown, CircleCheck, ClipboardCheck, History, MessageCircle, MessageCircleQuestion,
  RotateCcw, Send, ShieldCheck, X,
} from "lucide-react";
import type { ChiefReview, ConversationArtifact, PendingAction, ResolveActionParams, Session, Todo } from "../protocol";
import { useApp } from "../state";
import { useConversationDraft } from "../lib/conversation-drafts";
import { dateTime } from "../lib/format";
import { t } from "../lib/i18n";
import { compareTodoRequests, isChiefReviewActive } from "../lib/todoLifecycle";
import { ArtifactPreview, useOpenConversationFile } from "./ConversationArtifacts";
import { Markdown } from "./Markdown";
import { todoPullRequestUrl } from "./TodoPullRequests";
import { Modal } from "./ui";

function actionLabel(action: PendingAction): string {
  switch (action.action.kind) {
    case "askUser":
      return t("待回答");
    case "todoComplete":
      if (action.chiefReview?.status === "pending") return t("等待总管初审");
      return isChiefReviewActive(action) ? t("总管初审中") : t("待验收");
    case "larkReply":
      return t("回复飞书");
    case "githubComment":
      return t("评论 GitHub PR");
  }
}

function outcomeLabel(action: PendingAction): string {
  if (action.autoAuthorized) {
    return t(action.status === "failed" ? "自动回复失败" : "群策略已自动授权");
  }
  if (action.status === "failed") return t("执行失败");
  if (action.action.kind === "askUser") return t(action.status === "approved" ? "已回答" : "已关闭");
  if (action.action.kind === "todoComplete") {
    if (action.status === "rejected" && action.chiefReview?.status === "rejected") {
      return t(
        "总管已自动打回（第 {0}/{1} 轮）",
        String(action.chiefReview.round),
        String(action.chiefReview.maxRounds),
      );
    }
    return t(action.status === "approved" ? "已验收" : "已退回");
  }
  return t(action.status === "approved" ? "已批准" : "已拒绝");
}

function reviewBlock(todo: Todo, action: PendingAction): string | undefined {
  const snapshot = action.completionSnapshot;
  if (!snapshot) return t("本次提交未保存完成标准，请退回并重新提交验收");
  if (snapshot.doneWhen !== todo.doneWhen ||
      snapshot.doneWhenRevision !== (todo.doneWhenRevision ?? null)) {
    return t("完成标准已变更，请退回并重新提交验收");
  }
}

function ChiefReviewSummary({ review }: { review?: ChiefReview | null }) {
  if (!review) return null;
  const meta = review.status === "pending"
    ? {
        label: t("等待总管初审"),
        tone: "running",
        fallback: t(
          "已提交总管（{0}）只读初审（第 {1}/{2} 轮），你也可以直接拍板。",
          review.agentName,
          String(review.round),
          String(review.maxRounds),
        ),
      }
    : review.status === "running"
      ? {
          label: t("总管初审中"),
          tone: "running",
          fallback: t(
            "{0} 正在独立只读核对完成标准与交付物（第 {1}/{2} 轮）…",
            review.agentName,
            String(review.round),
            String(review.maxRounds),
          ),
        }
      : review.status === "passed"
        ? { label: t("总管初审通过"), tone: "passed", fallback: "" }
        : review.status === "rejected"
          ? { label: t("总管已自动打回"), tone: "rejected", fallback: "" }
          : review.status === "escalated"
            ? {
                label: t("打回达上限 · 待你拍板"),
                tone: "warn",
                fallback: t("已自动打回 {0} 轮仍存在缺口，请直接查看意见并决定。", String(review.maxRounds)),
              }
            : { label: t("初审异常 · 已转人工"), tone: "warn", fallback: "" };
  const summary = review.summary.trim() || meta.fallback;
  return (
    <div className={`chief-review-box tone-${meta.tone}`}>
      <div className="chief-review-head">
        <span className="chief-review-badge">{meta.label}</span>
        <span className="settings-row-meta">
          {review.agentName} · {t("第 {0}/{1} 轮", String(review.round), String(review.maxRounds))}
        </span>
      </div>
      {summary ? <p className="chief-review-summary">{summary}</p> : null}
      {review.checks.length > 0 ? (
        <ul className="chief-review-checks">
          {review.checks.map((check, index) => (
            <li key={`${index}-${check.criterion}`} className={`chief-review-check ${check.passed ? "ok" : "miss"}`}>
              <span className="chief-review-mark" aria-hidden="true">{check.passed ? "✓" : "✗"}</span>
              <div>
                <div className="chief-review-criterion">{check.criterion}</div>
                {check.note ? <div className="chief-review-note">{check.note}</div> : null}
              </div>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

function ReviewEvidence({ action, session, currentCriteria, onOpenLink }: {
  action: PendingAction;
  session?: Session;
  currentCriteria?: string;
  onOpenLink: (url: string) => void;
}) {
  const { bootstrap } = useApp();
  const [artifact, setArtifact] = useState<ConversationArtifact>();
  const fileLink = useRef<HTMLButtonElement>(null);
  const openFile = useOpenConversationFile(session, undefined, setArtifact);
  const snapshot = action.completionSnapshot;
  const workspaceName = snapshot?.workspaceId
    ? bootstrap?.workspaces.find((w) => w.id === snapshot.workspaceId)?.name ?? snapshot.workspaceId
    : undefined;
  const evidence = snapshot && [
    snapshot.branch && t("分支 {0}", snapshot.branch),
    workspaceName && t("工作区 {0}", workspaceName),
    snapshot.turnId && t("回合 {0}", snapshot.turnId),
  ].filter(Boolean);
  return (
    <>
      <ChiefReviewSummary review={action.chiefReview} />
      <dl className="todo-review-evidence">
        <div>
          <dt>{t("提交时的完成标准")}</dt>
          <dd>{snapshot ? snapshot.doneWhen.trim() || t("未填写完成标准") : t("提交时未保存")}</dd>
        </div>
        {currentCriteria !== undefined ? (
          <div>
            <dt>{t("当前完成标准")}</dt>
            <dd>{currentCriteria.trim() || t("未填写完成标准")}</dd>
          </div>
        ) : null}
        <div className="todo-review-delivery">
          <dt>{t("交付说明")}</dt>
          <dd className="todo-review-markdown">
            <Markdown text={action.detail} onOpenFile={openFile && ((path) => {
              fileLink.current = document.activeElement instanceof HTMLButtonElement ? document.activeElement : null;
              void openFile(path);
            })} />
          </dd>
        </div>
        {evidence?.length || snapshot?.pullRequests.length ? (
          <div className="todo-review-references">
            <dt>{t("证据引用")}</dt>
            {evidence?.length ? <dd>{evidence.join(" · ")}</dd> : null}
            {[...new Set(snapshot?.pullRequests)].map((value) => {
              const url = todoPullRequestUrl(value);
              return <dd key={value}>{url ? (
                <a href={url} target="_blank" rel="noreferrer" onClick={(event) => {
                  if (!window.agenta?.openExternal) return;
                  event.preventDefault();
                  onOpenLink(url);
                }}>{url}</a>
              ) : t("链接不可用")}</dd>;
            })}
          </div>
        ) : null}
      </dl>
      {artifact && session ? (
        <Modal title={artifact.title} width={800} onClose={() => setArtifact(undefined)} returnFocus={fileLink}>
          <ArtifactPreview artifact={artifact} sessionId={session.id} active />
        </Modal>
      ) : null}
    </>
  );
}

export function todoActionCardId(id: string) {
  return `todo-action-${id}`;
}

type Decision = "approve" | "reject" | "answer";

function QuestionAnswer({ id, disabled, busy, onAnswer }: {
  id: string;
  disabled: boolean;
  busy: boolean;
  onAnswer: (answer: string) => Promise<boolean>;
}) {
  const { draft, setDraft, clearDraft, ready, error } = useConversationDraft(`todo-answer:${id}`);
  const answerId = `answer-${id}`;
  return (
    <form className="todo-review-return" onSubmit={async (event) => {
      event.preventDefault();
      if (!disabled && ready && draft.text.trim() && await onAnswer(draft.text.trim())) clearDraft(draft);
    }}>
      <label className="field-label" htmlFor={answerId}>{t("你的答复")}</label>
      <textarea id={answerId} className="textarea" rows={3} required maxLength={4000}
        value={draft.text} disabled={busy} onChange={(event) => setDraft({ text: event.target.value })} />
      {error ? <p className="todo-inline-error" role="alert">{error.message}</p> : null}
      <div className="approval-actions">
        <button type="submit" className="primary primary-button" disabled={disabled || !ready || !draft.text.trim()}>
          <Send size={14} aria-hidden="true" />{t(busy ? "处理中…" : "回答并继续")}
        </button>
      </div>
    </form>
  );
}

function ReviewDecision({ id, disabled, criteriaBlock, acceptBlock, busy, ownerSubmission, onDecide }: {
  id: string;
  disabled: boolean;
  criteriaBlock?: string;
  acceptBlock?: string;
  ownerSubmission: boolean;
  busy?: Decision;
  onDecide: (decision: Decision, feedback?: string) => Promise<boolean>;
}) {
  const { draft, setDraft, clearDraft, ready, error } = useConversationDraft(`todo-review:${id}`);
  const [returning, setReturning] = useState(false);
  const editFeedback = returning || draft.text.length > 0;
  const feedbackId = `feedback-${id}`;
  const approveBlock = criteriaBlock ?? acceptBlock;
  const approveBlockId = `review-block-${id}`;

  async function decide(decision: Decision) {
    if (await onDecide(decision, decision === "reject" ? draft.text.trim() : undefined)) {
      clearDraft(draft);
    }
  }

  return editFeedback ? (
    <form className="todo-review-return" onSubmit={(event) => {
      event.preventDefault();
      if (draft.text.trim() && !disabled) void decide("reject");
    }}>
      <label className="field-label" htmlFor={feedbackId}>{t("需要补充或修正什么？")}</label>
      <textarea id={feedbackId} className="textarea" autoFocus={returning}
        rows={3} required maxLength={4000} value={draft.text} disabled={Boolean(busy)}
        onChange={(event) => setDraft({ text: event.target.value })} />
      {error ? <p className="todo-inline-error" role="alert">{error.message}</p> : null}
      <div className="approval-actions">
        <button type="button" className="ghost-button" disabled={Boolean(busy)} onClick={() => {
          setReturning(false);
          clearDraft(draft);
        }}>{t("取消")}</button>
        <button type="submit" className="primary primary-button" disabled={!draft.text.trim() || disabled}>
          <RotateCcw size={14} aria-hidden="true" />{t(busy === "reject" ? "处理中…" : ownerSubmission ? "退回本次验收" : "退回给 Agent")}
        </button>
      </div>
    </form>
  ) : (
    <>
      {approveBlock ? <p id={approveBlockId} className="todo-action-hint">{approveBlock}</p> : null}
      <div className="approval-actions">
        <button type="button" className={criteriaBlock ? "primary primary-button" : "ghost-button"} disabled={!ready || Boolean(busy)}
          onClick={() => setReturning(true)}><RotateCcw size={14} aria-hidden="true" />{t("退回修改")}</button>
        <button type="button" className={criteriaBlock ? "ghost-button" : "primary primary-button"} disabled={!ready || disabled || Boolean(approveBlock)}
          aria-describedby={approveBlock ? approveBlockId : undefined} onClick={() => void decide("approve")}>
          <CircleCheck size={15} aria-hidden="true" />{t(busy === "approve" ? "处理中…" : "验收完成")}
        </button>
      </div>
    </>
  );
}

export function TodoApprovals({ todo, visible, sessions, actions: recentActions, acceptBlock, mutationsPaused, onOpenSession, onJumpToSession, onOpenLink, onResolve }: {
  todo: Todo;
  visible: boolean;
  sessions: Session[];
  actions: PendingAction[];
  acceptBlock?: string;
  mutationsPaused: boolean;
  onOpenSession: (session: Session, focusId: string) => void;
  onJumpToSession?: (session: Session) => void;
  onOpenLink: (url: string) => void;
  onResolve: (action: PendingAction, params: ResolveActionParams) => Promise<PendingAction>;
}) {
  const { connection, rpc, toast } = useApp();
  const [stored, setStored] = useState<{ todoId: string; actions: PendingAction[] }>();
  const [historyError, setHistoryError] = useState<string>();
  const [historyRetry, retryHistory] = useState(0);
  useEffect(() => {
    if (connection !== "online") return;
    let cancelled = false;
    setHistoryError(undefined);
    void rpc<PendingAction[]>("approval.listForTodo", { todoId: todo.id }).then((actions) => {
      if (!cancelled) setStored({ todoId: todo.id, actions });
    }).catch((error: unknown) => {
      if (!cancelled) setHistoryError(error instanceof Error ? error.message : t("历史记录加载失败"));
    });
    return () => { cancelled = true; };
  }, [connection, historyRetry, rpc, todo.id]);
  const records = new Map((stored?.todoId === todo.id ? stored.actions : []).map((action) => [action.id, action]));
  for (const action of recentActions) records.set(action.id, action);
  const actions = [...records.values()];
  const deciding = useRef(false);
  const [busy, setBusy] = useState<{ id: string; decision: Decision }>();
  const [failure, setFailure] = useState<{ id: string; message: string }>();
  const closed = todo.status === "done" || todo.status === "archived";
  const pending = closed ? [] : actions.filter((action) => action.status === "pending").sort(compareTodoRequests);
  const resolved = actions.filter((action) => action.status !== "pending")
    .sort((a, b) => Date.parse(b.resolvedAt ?? b.createdAt) - Date.parse(a.resolvedAt ?? a.createdAt));
  const accepted = closed
    ? resolved.find((action) => action.action.kind === "todoComplete" && action.status === "approved")
    : undefined;
  const history = resolved.filter((action) => action !== accepted);
  if (!pending.length && !accepted && !history.length && !historyError) return null;

  async function decide(action: PendingAction, decision: Decision, feedback?: string): Promise<boolean> {
    if (deciding.current || connection !== "online" || closed || mutationsPaused || action.status !== "pending"
        || (action.action.kind === "todoComplete" && decision === "approve" && (acceptBlock || reviewBlock(todo, action)))) return false;
    deciding.current = true;
    setBusy({ id: action.id, decision });
    setFailure(undefined);
    try {
      const result = await onResolve(action, { id: action.id, decision, feedback });
      if (result.status === "failed") {
        setFailure({ id: action.id, message: result.result ? t(result.result) : t("执行失败") });
        return false;
      }
      const label = action.action.kind === "askUser" ? t("答复已保存") : action.action.kind === "todoComplete"
        ? t(decision === "approve" ? "已标记完成" : "已退回")
        : result.result ? t(result.result) : t("已处理");
      toast(label, "success");
      return true;
    } catch (error) {
      setFailure({ id: action.id, message: error instanceof Error ? t(error.message) : t("请求处理失败") });
      return false;
    } finally {
      deciding.current = false;
      setBusy(undefined);
    }
  }

  function sourceLink(action: PendingAction) {
    if (action.action.kind === "todoComplete" && !action.sessionId) {
      return <span className="settings-row-meta">{t("owner 手动提交")}</span>;
    }
    const session = sessions.find((entry) => entry.id === action.sessionId);
    const sessionTitle = session?.title.trim() || t("未命名会话");
    return session ? (
      <>
        <span className="approval-session-badge" title={sessionTitle}>
          {t("来源会话 · {0}", sessionTitle)}
        </span>
        {action.status === "pending" &&
        action.action.kind === "askUser" &&
        session.status !== "archived" &&
        onJumpToSession ? (
          <button
            type="button"
            className="ghost-button todo-quiet"
            onClick={() => onJumpToSession(session)}
          >
            <MessageCircle size={14} aria-hidden="true" />{t("去会话中回答")}
          </button>
        ) : null}
        <button type="button" className="ghost-button todo-quiet" onClick={() => onOpenSession(session, todoActionCardId(action.id))}>
          <History size={14} aria-hidden="true" />{t("查看提交会话")}
        </button>
      </>
    ) : <span className="settings-row-meta">{t("来源会话不可用")}</span>;
  }

  function historyEntry(action: PendingAction) {
    return (
      <section key={action.id} id={todoActionCardId(action.id)} tabIndex={-1} className="todo-action-record">
        <div className="approval-resolved">
          <strong>{action.title}</strong>
          <span className="settings-row-meta">{outcomeLabel(action)} · {action.resolvedAt
            ? dateTime(action.resolvedAt) : t("提交于 {0}", dateTime(action.createdAt))}</span>
        </div>
        {action.action.kind === "todoComplete" ? <ReviewEvidence action={action} onOpenLink={onOpenLink}
          session={sessions.find((entry) => entry.id === action.sessionId)} />
          : <p className="approval-detail">{action.detail}</p>}
        {action.result ? <p className="todo-action-result">{t(action.result)}</p> : null}
        {sourceLink(action)}
      </section>
    );
  }

  return (
    <section hidden={!visible} className="todo-approvals" aria-label={t("提问、审批与验收")}>
      {historyError ? (
        <div className="todo-action-source">
          <p className="todo-inline-error" role="alert">{t(historyError)}</p>
          <button type="button" className="ghost-button" disabled={connection !== "online"}
            onClick={() => retryHistory((value) => value + 1)}>{t("重试")}</button>
        </div>
      ) : null}
      {pending.length > 0 && connection !== "online" ? (
        <p className="todo-action-hint" role="status">{t("连接恢复后可用")}</p>
      ) : null}
      {failure && !pending.some((action) => action.id === failure.id) ? (
        <p className="todo-inline-error" role="alert">{failure.message}</p>
      ) : null}
      {pending.map((action, index) => {
        const review = action.action.kind === "todoComplete";
        const Icon = review ? ClipboardCheck : action.action.kind === "askUser" ? MessageCircleQuestion : ShieldCheck;
        const criteriaBlock = review ? reviewBlock(todo, action) : undefined;
        const decision = busy?.id === action.id ? busy.decision : undefined;
        const disabled = Boolean(busy) || mutationsPaused || connection !== "online";
        return (
          <details key={action.id} id={todoActionCardId(action.id)} tabIndex={-1} className="approval-card" open={index === 0}>
            <summary className="approval-card-head">
              <span className="approval-kind"><Icon size={15} aria-hidden="true" />{actionLabel(action)}</span>
              <strong>{action.title}</strong>
              <ChevronDown size={15} aria-hidden="true" />
            </summary>
            {review ? (
              <ReviewEvidence action={action} currentCriteria={criteriaBlock ? todo.doneWhen : undefined}
                onOpenLink={onOpenLink} session={sessions.find((entry) => entry.id === action.sessionId)} />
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
            <div className="todo-action-source">
              <span className="settings-row-meta">{t("提交于 {0}", dateTime(action.createdAt))}</span>
              {sourceLink(action)}
            </div>
            {failure?.id === action.id ? <p className="todo-inline-error" role="alert">{failure.message}</p> : null}
            {action.action.kind === "askUser" ? (
              <QuestionAnswer id={action.id} disabled={disabled} busy={Boolean(busy)}
                onAnswer={(answer) => decide(action, "answer", answer)} />
            ) : review ? (
              <ReviewDecision id={action.id} busy={decision} disabled={disabled} ownerSubmission={!action.sessionId}
                criteriaBlock={criteriaBlock} acceptBlock={acceptBlock}
                onDecide={(choice, feedback) => decide(action, choice, feedback)} />
            ) : (
              <div className="approval-actions">
                <button type="button" className="ghost-button" disabled={disabled} onClick={() => void decide(action, "reject")}>
                  <X size={14} aria-hidden="true" />{t(decision === "reject" ? "处理中…" : "拒绝")}
                </button>
                <button type="button" className="primary primary-button" disabled={disabled} onClick={() => void decide(action, "approve")}>
                  <Check size={15} aria-hidden="true" />{t(decision === "approve" ? "处理中…" : "批准并执行")}
                </button>
              </div>
            )}
          </details>
        );
      })}
      {accepted ? (
        <section className="approval-history">
          <h3><CircleCheck size={15} aria-hidden="true" />{t("最近一次验收")}</h3>
          {historyEntry(accepted)}
        </section>
      ) : null}
      {history.length ? (
        <details className="approval-history">
          <summary>{t("已处理的请求 · {0}", String(history.length))}</summary>
          {history.map(historyEntry)}
        </details>
      ) : null}
    </section>
  );
}
