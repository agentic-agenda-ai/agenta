import { useCallback, useEffect, useRef, useState } from "react";
import {
  Check, ChevronDown, CircleCheck, ClipboardCheck, History, MessageCircle, MessageCircleQuestion,
  RotateCcw, ShieldCheck, X,
} from "lucide-react";
import type {
  AssignmentReceipt, ChiefReview, ConversationArtifact, ExternalFileView, PendingAction,
  ResolveActionParams, Session, Todo,
} from "../protocol";
import { useApp } from "../state";
import { artifactFileName } from "../lib/conversation-artifacts";
import { useConversationDraft } from "../lib/conversation-drafts";
import { dateTime } from "../lib/format";
import { t } from "../lib/i18n";
import { sessionAgentName } from "../lib/entityLifecycle";
import { isAssignmentClosed } from "../lib/teamTasks";
import { executionLabel } from "../lib/teamRuntime";
import { compareTodoRequests, isChiefReviewActive } from "../lib/todoLifecycle";
import { echoesTodoTitle } from "../lib/todoPresentation";
import { useOpenConversationFile } from "./useOpenConversationFile";
import { ArtifactPreview, ExternalFilePreview } from "./ConversationArtifacts";
import { Markdown } from "./Markdown";
import { MarkdownField } from "./MarkdownField";
import { QuestionAnswer } from "./QuestionAnswer";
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
  if (action.status === "superseded") return t("已由新验收申请替代");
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
  const summary = review.summary?.trim() || meta.fallback;
  return (
    <div className={`chief-review-box tone-${meta.tone}`}>
      <div className="chief-review-head">
        <span className="chief-review-badge">{meta.label}</span>
        <span className="settings-row-meta">
          {t("模型初审 · {0}", review.agentName)} · {t("第 {0}/{1} 轮", String(review.round), String(review.maxRounds))}
        </span>
      </div>
      {summary ? <p className="chief-review-summary" dir="auto">{summary}</p> : null}
    </div>
  );
}

type ReviewPreview =
  | { kind: "artifact"; artifact: ConversationArtifact }
  | { kind: "external"; file: ExternalFileView; sessionId: string };

function ReviewDetails({ action, session, sessions, currentCriteria, onOpenLink, onOpenSession }: {
  action: PendingAction;
  session?: Session;
  sessions: Session[];
  onOpenSession: (session: Session, focusId: string) => void;
  currentCriteria?: string;
  onOpenLink: (url: string) => void;
}) {
  const { bootstrap } = useApp();
  const [preview, setPreview] = useState<ReviewPreview>();
  const fileLink = useRef<HTMLElement>(null);
  const openArtifact = useCallback(
    (artifact: ConversationArtifact) => setPreview({ kind: "artifact", artifact }),
    [],
  );
  const openExternal = useCallback(
    (file: ExternalFileView, sessionId: string) => setPreview({ kind: "external", file, sessionId }),
    [],
  );
  const { openFile, linkPanel } = useOpenConversationFile(session, undefined, openArtifact, openExternal);
  const snapshot = action.completionSnapshot;
  const checks = action.chiefReview?.checks ?? [];
  // Legacy reviews can predate the last adoption. Identify those late
  // receipts separately instead of presenting them as submission evidence.
  const receipts: AssignmentReceipt[] = snapshot?.assignments ?? (action.sessionId ? sessions.flatMap((s) => {
    const work = s.assignment;
    if (s.todoId !== action.todoId || work?.sourceSessionId !== action.sessionId || !work.acceptedAt ||
        (action.status !== "pending" && Date.parse(work.acceptedAt) > Date.parse(action.createdAt))) return [];
    return [{ sessionId: s.id, agentName: sessionAgentName(s, bootstrap?.agents ?? []),
      runtime: s.runtime, model: s.model, progress: work.progress,
      title: work.title, acceptedAt: work.acceptedAt, note: work.note }];
  }) : []);
  const pullRequests = snapshot?.pullRequests ?? [];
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
      <details className="todo-review-details">
        <summary>{t("验收详情与交付说明")}</summary>
        <dl className="todo-review-evidence">
          <div>
            <dt>{t("提交时的完成标准")}</dt>
            <dd className="todo-review-criteria">
              {snapshot ? (snapshot.doneWhen.trim()
                ? <Markdown text={snapshot.doneWhen} />
                : t("未填写完成标准")) : t("提交时未保存")}
            </dd>
          </div>
          {currentCriteria !== undefined ? (
            <div>
              <dt>{t("当前完成标准")}</dt>
              <dd className="todo-review-criteria">
                {currentCriteria.trim()
                  ? <Markdown text={currentCriteria} />
                  : t("未填写完成标准")}
              </dd>
            </div>
          ) : null}
          {checks.length > 0 ? (
            <div className="todo-review-checklist">
              <dt>{t("总管初审清单")}</dt>
              <dd>
                <ul className="chief-review-checks">
                  {checks.map((check, index) => (
                    <li key={`${index}-${check.criterion}`} className={`chief-review-check ${check.passed ? "ok" : "miss"}`}>
                      <span className="chief-review-mark" aria-hidden="true">{check.passed ? "✓" : "✗"}</span>
                      <div>
                        <div className="chief-review-criterion">{check.criterion}</div>
                        {check.note ? <div className="chief-review-note">{check.note}</div> : null}
                      </div>
                    </li>
                  ))}
                </ul>
              </dd>
            </div>
          ) : null}
          {receipts.length > 0 ? (
            <div className="todo-review-contributions">
              <dt>{t(snapshot?.assignments ? "提交时已采纳的分工 · {0}" : "会话中的采纳记录 · {0}", String(receipts.length))}</dt>
              <dd>
                {receipts.map((receipt) => {
                  const member = sessions.find(s => s.todoId === action.todoId && s.id === receipt.sessionId);
                  const execution = receipt.runtime
                    ? executionLabel({ runtime: receipt.runtime, model: receipt.model ?? "" }, bootstrap?.runtimes)
                    : receipt.model;
                  const progress = receipt.progress;
                  return (
                    <div key={receipt.sessionId} className="todo-contribution">
                      <div>
                        <strong>{[receipt.agentName, receipt.title].filter(Boolean).join(" · ")}</strong>
                        {execution && <div className="settings-row-meta" dir="auto">{execution}</div>}
                        {progress && (
                          <p dir="auto">
                            <time dateTime={progress.reportedAt}>
                              {t("成员汇报 · {0}% · {1}", progress.percent, dateTime(progress.reportedAt))}
                            </time>
                            <br />{progress.summary}
                          </p>
                        )}
                        {receipt.note && <p dir="auto">{receipt.note}</p>}
                        <time dateTime={receipt.acceptedAt}>
                          {!snapshot?.assignments && Date.parse(receipt.acceptedAt) > Date.parse(action.createdAt)
                            ? t("提交后采纳 · {0}", dateTime(receipt.acceptedAt)) : t("采纳时间 · {0}", dateTime(receipt.acceptedAt))}
                        </time>
                      </div>
                      {member ? (
                        <button type="button" className="ghost-button todo-quiet"
                          onClick={() => onOpenSession(member, todoActionCardId(action.id))}
                          aria-label={t("查看分工会话 · {0}", receipt.title)}>
                          <History size={14} aria-hidden="true" />{t("查看分工")}
                        </button>
                      ) : <span className="settings-row-meta">{t("来源会话不可用")}</span>}
                    </div>
                  );
                })}
              </dd>
            </div>
          ) : null}
          <div className="todo-review-delivery">
            <dt>{t(action.sessionId ? "执行 Agent 的交付说明" : "交付说明")}</dt>
            <dd className="todo-review-markdown">
              <Markdown text={action.detail} onOpenFile={openFile && ((path) => {
                fileLink.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
                void openFile(path);
              })} />
            </dd>
          </div>
          {evidence?.length || pullRequests.length ? (
            <div className="todo-review-references">
              <dt>{t("证据引用")}</dt>
              {evidence?.length ? <dd>{evidence.join(" · ")}</dd> : null}
              {[...new Set(pullRequests)].map((value) => {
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
      </details>
      {linkPanel}
      {preview && (preview.kind === "external" || session) ? (
        <Modal
          title={preview.kind === "external" ? preview.file.title : artifactFileName(preview.artifact)}
          width={800}
          onClose={() => setPreview(undefined)}
          returnFocus={fileLink}
        >
          {preview.kind === "external" ? (
            <ExternalFilePreview
              file={preview.file}
              sessionId={preview.sessionId}
              onOpenFile={openFile}
              active
            />
          ) : session ? (
            <ArtifactPreview
              artifact={preview.artifact}
              sessionId={preview.artifact.sessionId ?? session.id}
              onOpenFile={openFile}
              active
            />
          ) : null}
        </Modal>
      ) : null}
    </>
  );
}

export function todoActionCardId(id: string) {
  return `todo-action-${id}`;
}

type Decision = "approve" | "reject" | "answer";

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
  const feedbackLength = Array.from(draft.text).length;
  const feedbackOverLimit = feedbackLength > 4000;
  const approveBlock = criteriaBlock ?? acceptBlock;
  const approveBlockId = `review-block-${id}`;

  async function decide(decision: Decision) {
    if (decision === "reject" && feedbackOverLimit) return;
    if (await onDecide(decision, decision === "reject" ? draft.text.trim() : undefined)) {
      clearDraft(draft);
    }
  }

  return editFeedback ? (
    <form className="todo-review-return" onSubmit={(event) => {
      event.preventDefault();
      if (draft.text.trim() && !disabled && !feedbackOverLimit) void decide("reject");
    }}>
      <label className="field-label" htmlFor={feedbackId}>{t("需要补充或修正什么？")}</label>
      <MarkdownField
        id={feedbackId}
        className="textarea"
        rows={3}
        aria-label={t("需要补充或修正什么？")}
        aria-describedby={feedbackOverLimit ? `${feedbackId}-count` : undefined}
        autoFocus={returning}
        value={draft.text}
        disabled={Boolean(busy)}
        onChange={(value) => setDraft({ text: value })}
      />
      {feedbackOverLimit ? (
        <span id={`${feedbackId}-count`} className="todo-field-count">
          {t("{0}/{1} 字", feedbackLength, 4000)}
        </span>
      ) : null}
      {error ? <p className="todo-inline-error" role="alert">{error.message}</p> : null}
      <div className="approval-actions">
        <button type="button" className="ghost-button" disabled={Boolean(busy)} onClick={() => {
          setReturning(false);
          clearDraft(draft);
        }}>{t("取消")}</button>
        <button type="submit" className="primary primary-button" disabled={!draft.text.trim() || disabled || feedbackOverLimit}>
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
  const unreviewed = sessions.filter(s =>
    s.todoId === todo.id && s.status !== "archived" && s.assignment && !isAssignmentClosed(s.assignment));
  const teamBlock = unreviewed.length
    ? t("还有 {0} 份分工未采纳，请先由组长核对，或退回修改。", String(unreviewed.length))
    : undefined;
  const completionBlock = acceptBlock ?? teamBlock;

  async function decide(action: PendingAction, decision: Decision, feedback?: string): Promise<boolean> {
    if (deciding.current || connection !== "online" || closed || mutationsPaused || action.status !== "pending"
        || (action.action.kind === "todoComplete" && decision === "approve" && (completionBlock || reviewBlock(todo, action)))) return false;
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

  function sourceLink(action: PendingAction, session?: Session) {
    const completion = action.action.kind === "todoComplete";
    if (completion && !action.sessionId) {
      return <span className="settings-row-meta">{t("owner 手动提交")}</span>;
    }
    const sessionTitle = session?.title.trim() || t("未命名会话");
    // Sessions spawned for the Todo inherit its title; the button below already links the session.
    const echoed = echoesTodoTitle(session?.title, todo.title);
    const source = completion
      ? echoed ? t("执行 Agent 提交") : t("执行 Agent 提交 · {0}", sessionTitle)
      : echoed ? t("来自本 Todo 的会话") : t("来源会话 · {0}", sessionTitle);
    const unavailable = t("来源会话不可用");
    const liveCompletion = Boolean(
      session && completion && todo.status !== "archived" &&
      session.todoId === todo.id && session.status !== "archived" && onJumpToSession,
    );
    return session ? (
      <>
        <span className="approval-session-badge" data-tooltip={sessionTitle} data-tooltip-overflow="">
          {source}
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
        <button
          type="button"
          className="ghost-button todo-quiet"
          onClick={() => liveCompletion && onJumpToSession
            ? onJumpToSession(session)
            : onOpenSession(session, todoActionCardId(action.id))}
        >
          {liveCompletion
            ? <MessageCircle size={14} aria-hidden="true" />
            : <History size={14} aria-hidden="true" />}{t("查看提交会话")}
        </button>
      </>
    ) : <span className="settings-row-meta">{completion ? t("执行 Agent 提交 · {0}", unavailable) : unavailable}</span>;
  }

  function historyEntry(action: PendingAction) {
    const review = action.action.kind === "todoComplete";
    const question = action.action.kind === "askUser";
    const session = sessions.find((entry) => entry.id === action.sessionId);
    return (
      <section key={action.id} id={todoActionCardId(action.id)} tabIndex={-1} className="todo-action-record">
        <div className="approval-resolved">
          <strong>{question ? t(action.title) : action.title}</strong>
          <span className="settings-row-meta">{outcomeLabel(action)} · {action.resolvedAt
            ? dateTime(action.resolvedAt) : t("提交于 {0}", dateTime(action.createdAt))}</span>
        </div>
        {review ? (action.status !== "superseded" && <ChiefReviewSummary review={action.chiefReview} />)
          : question ? <div className="question-markdown approval-question-detail" dir="auto"><Markdown text={action.detail} /></div>
            : <p className="approval-detail">{action.detail}</p>}
        {action.result && action.status !== "superseded" ? (
          review ? (
            <div className="todo-action-result todo-action-result-markdown">
              <Markdown text={t(action.result)} />
            </div>
          ) : (
            <p className="todo-action-result">{question && action.status === "approved" ? action.result : t(action.result)}</p>
          )
        ) : null}
        {review ? <>
          <div className="todo-action-source">{sourceLink(action, session)}</div>
          <ReviewDetails action={action} session={session} sessions={sessions} onOpenSession={onOpenSession} onOpenLink={onOpenLink} />
        </> : sourceLink(action, session)}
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
        const question = action.action.kind === "askUser";
        const session = sessions.find((entry) => entry.id === action.sessionId);
        const promptId = `${todoActionCardId(action.id)}-prompt`;
        const Icon = review ? ClipboardCheck : question ? MessageCircleQuestion : ShieldCheck;
        const criteriaBlock = review ? reviewBlock(todo, action) : undefined;
        const decision = busy?.id === action.id ? busy.decision : undefined;
        const disabled = Boolean(busy) || mutationsPaused || connection !== "online";
        return (
          <details key={action.id} id={todoActionCardId(action.id)} tabIndex={-1} className="approval-card" open={index === 0}>
            <summary className="approval-card-head">
              <span className="approval-kind"><Icon size={15} aria-hidden="true" />{actionLabel(action)}</span>
              {echoesTodoTitle(action.title, todo.title) ? null
                : <strong>{question ? t(action.title) : action.title}</strong>}
              <ChevronDown size={15} aria-hidden="true" />
            </summary>
            {review ? (
              <ChiefReviewSummary review={action.chiefReview} />
            ) : question ? (
              <div id={promptId} className="question-markdown approval-question-detail" dir="auto"><Markdown text={action.detail} /></div>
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
              {sourceLink(action, session)}
            </div>
            {!question && failure?.id === action.id ? <p className="todo-inline-error" role="alert">{failure.message}</p> : null}
            {question ? (
              <QuestionAnswer id={action.id} promptId={promptId} disabled={disabled} waitUntil={action.questionWaitUntil}
                errorMessage={failure?.id === action.id ? failure.message : undefined}
                onAnswer={(answer) => decide(action, "answer", answer)} />
            ) : review ? (
              <ReviewDecision id={action.id} busy={decision} disabled={disabled} ownerSubmission={!action.sessionId}
                criteriaBlock={criteriaBlock} acceptBlock={completionBlock}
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
            {review ? (
              <ReviewDetails action={action} session={session} sessions={sessions} onOpenSession={onOpenSession}
                currentCriteria={criteriaBlock ? todo.doneWhen : undefined} onOpenLink={onOpenLink} />
            ) : null}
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
