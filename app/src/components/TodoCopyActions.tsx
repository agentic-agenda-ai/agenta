import { useEffect, useRef, useState, type FormEvent, type RefObject } from "react";
import { t } from "../lib/i18n";
import type { PublishTodoCopyParams, Todo, TodoCopy } from "../protocol";
import { useApp } from "../state";
import type { SharedCaptureTarget } from "../lib/quickCaptureDraft";
import { SharedProjectPicker } from "./SharedQuickCapture";
import { Modal } from "./ui";

function sameTarget(copy: TodoCopy, target?: Pick<SharedCaptureTarget, "spaceId" | "projectId">) {
  return copy.spaceId === target?.spaceId && copy.projectId === target?.projectId;
}

function invalidEvidenceLink(link: string) {
  if (!/^https?:/iu.test(link) || /\s/u.test(link)) return true;
  try {
    const url = new URL(link);
    return !url.hostname || !!url.username || !!url.password;
  } catch {
    return true;
  }
}

export function TodoCopyActions({ todo, onOpen }: {
  todo: Todo;
  onOpen: (spaceId: string, projectId: string, todoId: string) => void;
}) {
  const { rpc, connection, toast } = useApp();
  const [copies, setCopies] = useState<TodoCopy[]>([]);
  const [copyLoad, setCopyLoad] = useState<"loaded" | "failed">();
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [dialog, setDialog] = useState<{ retry?: TodoCopy }>();
  const trigger = useRef<HTMLButtonElement | null>(null);
  const mutation = useRef(0);
  const online = connection === "online";

  useEffect(() => {
    if (!online) return;
    let active = true;
    const version = mutation.current;
    void rpc<TodoCopy[]>("todo.listCopies", { todoId: todo.id }).then((result) => {
      if (active && version === mutation.current) {
        setCopies(result);
        setCopyLoad("loaded");
      }
    }).catch(() => {
      if (active && version === mutation.current) setCopyLoad("failed");
    });
    return () => { active = false; };
  }, [online, rpc, todo.id, loadAttempt]);

  function open(copy: TodoCopy) {
    if (copy.sharedTodoId) onOpen(copy.spaceId, copy.projectId, copy.sharedTodoId);
  }

  async function publish(params: PublishTodoCopyParams) {
    mutation.current += 1;
    try {
      const copy = await rpc<TodoCopy>("todo.publishCopy", params);
      setCopies((current) => [copy, ...current.filter((entry) => !sameTarget(entry, copy))]);
      setDialog(undefined);
      toast(t("已发布共享副本"), "success");
    } catch (error) {
      // A failed reply can still mean the Hub committed the copy.
      const latest = await rpc<TodoCopy[]>("todo.listCopies", { todoId: todo.id }).catch(() => undefined);
      if (latest) {
        setCopies(latest);
        if (latest.some((copy) => sameTarget(copy, params) && copy.sharedTodoId)) {
          setDialog(undefined);
          toast(t("已发布共享副本"), "success");
          return;
        }
      }
      throw error;
    }
  }

  return (
    <div className="todo-prerequisites">
      <button className="ghost-button" type="button" disabled={!online || copyLoad !== "loaded"}
        onClick={(event) => { trigger.current = event.currentTarget; setDialog({}); }}>{t("发布副本")}</button>
      {copyLoad === "failed" ? (
        <button className="ghost-button" type="button" disabled={!online} onClick={() => {
          setCopyLoad(undefined);
          setLoadAttempt((value) => value + 1);
        }}>{t("重试加载共享副本")}</button>
      ) : null}
      {copies.map((copy) => (
        <button key={`${copy.spaceId}/${copy.projectId}`} className="ghost-button" type="button" disabled={!online}
          onClick={(event) => {
            if (copy.sharedTodoId) open(copy);
            else {
              trigger.current = event.currentTarget;
              setDialog({ retry: copy });
            }
          }}>
          {t(copy.sharedTodoId ? "打开共享副本 · {0} / {1}" : "重试发布 · {0} / {1}", copy.spaceName, copy.projectName)}
        </button>
      ))}
      {dialog ? (
        <PublishTodoCopyDialog todo={todo} copies={copies} retry={dialog.retry} onPublish={publish}
          online={online} onOpen={open} onClose={() => setDialog(undefined)} returnFocus={trigger} />
      ) : null}
    </div>
  );
}

function PublishTodoCopyDialog({ todo, copies, retry, online, onPublish, onOpen, onClose, returnFocus }: {
  todo: Todo;
  copies: TodoCopy[];
  retry?: TodoCopy;
  online: boolean;
  onPublish: (params: PublishTodoCopyParams) => Promise<void>;
  onOpen: (copy: TodoCopy) => void;
  onClose: () => void;
  returnFocus: RefObject<HTMLButtonElement | null>;
}) {
  const [target, setTarget] = useState<SharedCaptureTarget | undefined>(retry);
  const [title, setTitle] = useState(todo.title);
  const [description, setDescription] = useState(todo.description);
  const [doneWhen, setDoneWhen] = useState(todo.doneWhen);
  const [includeDescription, setIncludeDescription] = useState(false);
  const [includeDoneWhen, setIncludeDoneWhen] = useState(false);
  const [links, setLinks] = useState("");
  const [busy, setBusy] = useState(false);
  const submitting = useRef(false);
  const [error, setError] = useState("");
  const existing = copies.find((copy) => sameTarget(copy, target));
  const pending = existing?.pendingFields;
  const recorded = Boolean(existing);
  const disabled = busy || recorded;
  const formId = "publish-personal-todo-copy";
  const fields = pending ?? {
    title: title.trim(),
    description: includeDescription ? description : "",
    doneWhen: includeDoneWhen ? doneWhen : "",
    evidenceLinks: links.split(/\r?\n/).map((link) => link.trim()).filter(Boolean),
  };
  const linkError = recorded ? "" : fields.evidenceLinks.length > 20
    ? t("最多可分享 20 条证据链接")
    : fields.evidenceLinks.some(invalidEvidenceLink) ? t("请输入有效的 HTTP 或 HTTPS 证据链接，链接中不能含登录凭证。") : "";
  const canPublish = online && !busy && !!target && (!!existing?.sharedTodoId || !!fields.title && !linkError);

  async function confirm(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canPublish || !target || submitting.current) return;
    if (existing?.sharedTodoId) {
      onClose();
      onOpen(existing);
      return;
    }
    submitting.current = true;
    setBusy(true);
    setError("");
    try {
      await onPublish({
        todoId: todo.id, spaceId: target.spaceId, projectId: target.projectId,
        fields,
      });
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : t("发布失败，请重试。"));
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  }

  return (
    <Modal title={t("发布副本")} width={560} initialFocus="#publish-copy-title" returnFocus={returnFocus}
      onClose={() => { if (!busy) onClose(); }}
      footer={<>
        <button className="ghost-button" type="button" disabled={busy} onClick={onClose}>{t("取消")}</button>
        <button className="primary-button" type="submit" form={formId}
          disabled={!canPublish}>
          {t(existing?.sharedTodoId ? "打开共享副本" : pending ? "重试发布" : "确认发布")}
        </button>
      </>}>
      <form id={formId} className="capture-body" onSubmit={(event) => void confirm(event)}>
        <p className="capture-sharing-note">{t("原 Todo · {0}", todo.title)}</p>
        {retry && target ? (
          <p className="capture-sharing-note" role="status">{t("此 Todo 将对「{0}」的空间成员可见。", target.spaceName)}</p>
        ) : <SharedProjectPicker idPrefix="publish-copy" busy={busy} onTarget={setTarget} />}
        {existing?.sharedTodoId ? null : <>
          <label className="field-label" htmlFor="publish-copy-title">{t("标题")}</label>
          <input id="publish-copy-title" className="text-input" value={pending?.title ?? title}
            readOnly={disabled} onChange={(event) => setTitle(event.target.value)} />
          <label><input type="checkbox" checked={pending ? Boolean(pending.description) : includeDescription}
            disabled={disabled} onChange={(event) => setIncludeDescription(event.target.checked)} />
            {t("包含正文")}
          </label>
          {(pending?.description || (!pending && includeDescription)) ? (
            <textarea className="textarea" rows={3} aria-label={t("正文")} value={pending?.description ?? description}
              readOnly={disabled} onChange={(event) => setDescription(event.target.value)} />
          ) : null}
          <label><input type="checkbox" checked={pending ? Boolean(pending.doneWhen) : includeDoneWhen}
            disabled={disabled} onChange={(event) => setIncludeDoneWhen(event.target.checked)} />
            {t("包含完成标准")}
          </label>
          {(pending?.doneWhen || (!pending && includeDoneWhen)) ? (
            <textarea className="textarea" rows={2} aria-label={t("完成标准")} value={pending?.doneWhen ?? doneWhen}
              readOnly={disabled} onChange={(event) => setDoneWhen(event.target.value)} />
          ) : null}
          <label className="field-label" htmlFor="publish-copy-links">{t("可共享的证据链接（每行一条）")}</label>
          <textarea id="publish-copy-links" className="textarea" rows={2}
            value={pending?.evidenceLinks.join("\n") ?? links} readOnly={disabled}
            aria-invalid={!!linkError} aria-describedby={linkError ? "publish-copy-link-error" : undefined}
            onChange={(event) => setLinks(event.target.value)} />
          {linkError ? <p id="publish-copy-link-error" className="capture-error" role="alert">{linkError}</p> : null}
          <details className="capture-copy-preview">
            <summary>{t("预览共享内容")}</summary>
            <strong>{fields.title}</strong>
            {fields.description ? <div>{fields.description}</div> : null}
            {fields.doneWhen ? <div><b>{t("完成标准")}</b><div>{fields.doneWhen}</div></div> : null}
            {fields.evidenceLinks.length ? <div>{fields.evidenceLinks.join("\n")}</div> : null}
          </details>
        </>}
        {error ? <p className="todo-inline-error" role="alert">{error}</p> : null}
      </form>
    </Modal>
  );
}
