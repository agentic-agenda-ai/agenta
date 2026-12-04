import { useEffect, useState } from "react";
import type {
  PublishTodoReviewParams, Todo, TodoInvite, TodoInviteParams, TodoReviewState, TodoShareStatus,
} from "../protocol";
import { useApp } from "../state";
import { dateTime } from "../lib/format";
import { t } from "../lib/i18n";

const reviewLabels: Record<TodoReviewState, string> = {
  waiting_for_submission: "等待发布当前验收版本",
  waiting_for_reviewer: "等待协作者验收",
  approved: "协作者已同意，可在验收卡完成",
  changes_requested: "协作者提出了修改",
  returned: "owner 已退回本次验收",
  completed: "双方已验收",
};

export function useTodoShare(todo: Todo, visible: boolean) {
  const { connection, rpc } = useApp();
  const [loaded, setLoaded] = useState<{ id: string; status?: TodoShareStatus; error?: string }>();
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    if (!visible || connection !== "online") return;
    let current = true;
    void rpc<TodoShareStatus>("todo.shareStatus", { todoId: todo.id }).then((status) => {
      if (current) setLoaded({ id: todo.id, status });
    }).catch((failure: unknown) => {
      if (current) setLoaded({ id: todo.id, error: String(failure instanceof Error ? failure.message : failure) });
    });
    return () => { current = false; };
  }, [connection, rpc, todo, visible, revision]);

  return {
    status: loaded?.id === todo.id ? loaded.status : undefined,
    error: loaded?.id === todo.id ? loaded.error : undefined,
    reload: () => setRevision((previous) => previous + 1),
  };
}

export function TodoSharing({ todo, sharing }: { todo: Todo; sharing: ReturnType<typeof useTodoShare> }) {
  const { rpc, connection } = useApp();
  const [title, setTitle] = useState(() => Array.from(todo.title).slice(0, 200).join(""));
  const [goal, setGoal] = useState("");
  const [reviewer, setReviewer] = useState(false);
  const [days, setDays] = useState(7);
  const [evidence, setEvidence] = useState("");
  const [invite, setInvite] = useState<{ shareId: string; url: string }>();
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string>();
  const { status, reload } = sharing;
  const share = status?.share;
  const blocked = busy || connection !== "online";
  const closed = todo.status === "done" || todo.status === "archived";
  const currentLink = share?.active && !share.accepted && invite?.shareId === share.id ? invite.url : undefined;

  async function mutate(work: () => Promise<void>) {
    setBusy(true);
    setError(undefined);
    try {
      await work();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "共享操作失败");
    } finally {
      setBusy(false);
      reload();
    }
  }

  return (
    <details className="card todo-sharing">
      <summary>{t("共享 Todo")}</summary>
      {error || sharing.error ? <p role="alert">{t(error ?? sharing.error ?? "")}</p> : null}
      {!status ? <p role="status">{t("共享状态尚未加载")}</p> : null}
      {status?.reviewRequired && !closed ? (
        <p className="todo-action-hint">{t("已启用共同验收。撤销或到期后须重新邀请评审者。")}</p>
      ) : null}
      {share?.active ? (
        <>
          <p>{t(share.reviewer ? "共同验收" : "只读访问")} · {t(share.accepted ? "已接受" : "等待接受")} · {t("有效至 {0}", dateTime(share.expiresAt))}</p>
          {currentLink ? (
            <div className="todo-sharing-fields">
              <label>{t("一次性邀请链接")}
                <input className="input" readOnly value={currentLink} onFocus={(event) => event.currentTarget.select()} />
              </label>
              <button className="ghost-button" type="button" onClick={async () => {
                try {
                  await navigator.clipboard.writeText(currentLink);
                  setCopied(true);
                } catch {
                  setError("请选中链接并手动复制");
                }
              }}>{t(copied ? "已复制" : "复制邀请")}</button>
            </div>
          ) : !share.accepted ? <p>{t("邀请已生成。若链接未保存，可撤销并重新生成。")}</p> : null}
          <button type="button" className="ghost-button" disabled={blocked} onClick={() => {
            if (!window.confirm(t("撤销后，邀请和协作者的访问都会失效。确认撤销？"))) return;
            void mutate(async () => {
              await rpc<TodoShareStatus>("todo.shareRevoke", { todoId: todo.id, shareId: share.id });
              setInvite(undefined);
            });
          }}>{t("撤销共享")}</button>
          {share.review ? (
            <p role="status">{t(reviewLabels[share.review.state])}</p>
          ) : null}
          {share.reviewer && !closed ? (
            <form className="todo-sharing-fields" onSubmit={(event) => {
              event.preventDefault();
              const params: PublishTodoReviewParams = {
                todoId: todo.id,
                shareId: share.id,
                latestActionId: status?.latestActionId ?? null,
                previousVersion: share.review?.version ?? null,
                criteriaRevision: todo.doneWhenRevision ?? null,
                evidence: evidence.trim(),
              };
              void mutate(async () => {
                await rpc<TodoShareStatus>("todo.sharePublish", params);
                setEvidence("");
              });
            }}>
              <p>{t("每次发布都会要求协作者重新评审。")}</p>
              <div>
                <strong>{t("将分享的完成标准")}</strong>
                <div className="todo-field-content">{todo.doneWhen || t("请先填写完成标准")}</div>
              </div>
              <label>{t("可分享的验收证据")}
                <textarea className="textarea" rows={3} required maxLength={4000} value={evidence}
                  onChange={(event) => setEvidence(event.target.value)} />
              </label>
              <p className="todo-action-hint">{t("请移除机器路径、凭证和私有内容。分享文字按纯文本显示。")}</p>
              <button className="primary primary-button" type="submit"
                disabled={blocked || !evidence.trim() || !todo.doneWhen.trim()}>
                {t("发布验收版本")}
              </button>
            </form>
          ) : null}
        </>
      ) : status && !closed ? (
        <form className="todo-sharing-fields" onSubmit={(event) => {
          event.preventDefault();
          const params: TodoInviteParams = {
            todoId: todo.id, title: title.trim(), goal: goal.trim(),
            reviewer: reviewer || status.reviewRequired, days, criteriaRevision: todo.doneWhenRevision ?? null,
          };
          void mutate(async () => {
            const result = await rpc<TodoInvite>("todo.shareInvite", params);
            if (result.status.share) setInvite({ shareId: result.status.share.id, url: result.url });
            setCopied(false);
          });
        }}>
          {share ? <p>{t("上一份共享已失效")}</p> : null}
          <label>{t("共享标题")}
            <input className="input" required maxLength={200} value={title} onChange={(event) => setTitle(event.target.value)} />
          </label>
          <label>{t("共享目标")}
            <textarea className="textarea" rows={2} maxLength={4000} value={goal} onChange={(event) => setGoal(event.target.value)} />
          </label>
          <div>
            <strong>{t("将分享的完成标准")}</strong>
            <div className="todo-field-content">{todo.doneWhen || t("未填写完成标准")}</div>
          </div>
          <p className="todo-action-hint">{t("请移除机器路径、凭证和私有内容。分享文字按纯文本显示。")}</p>
          <label>{t("有效期")}
            <select value={days} onChange={(event) => setDays(Number(event.target.value))}>
              <option value={1}>{t("1 天")}</option>
              <option value={7}>{t("7 天")}</option>
            </select>
          </label>
          <label className="todo-sharing-checkbox">
            <input type="checkbox" checked={reviewer || status.reviewRequired} disabled={status.reviewRequired}
              onChange={(event) => setReviewer(event.target.checked)} />
            {t("启用共同验收")}
          </label>
          <p className="todo-action-hint">{t("启用后，协作者同意当前版本，owner 才能完成 Todo。")}</p>
          <button className="primary primary-button" type="submit" disabled={blocked || !title.trim()}>{t("生成邀请")}</button>
        </form>
      ) : null}
      <button type="button" className="ghost-button" disabled={blocked} onClick={reload}>{t("刷新共享状态")}</button>
    </details>
  );
}
