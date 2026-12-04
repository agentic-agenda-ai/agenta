import { useEffect, useRef, useState, type FormEvent, type RefObject } from "react";
import { t } from "../lib/i18n";
import type { PublishTodoCopyParams, Todo, TodoCopy } from "../protocol";
import { useApp } from "../state";
import { SharedProjectPicker, type SharedCaptureTarget } from "./SharedQuickCapture";
import { Modal } from "./ui";

function sameTarget(copy: TodoCopy, target?: SharedCaptureTarget) {
  return copy.spaceId === target?.spaceId && copy.projectId === target?.projectId;
}

export function TodoCopyActions({ todo, onOpen }: {
  todo: Todo;
  onOpen: (spaceId: string, projectId: string, todoId: string) => void;
}) {
  const { rpc, connection, toast } = useApp();
  const [copies, setCopies] = useState<TodoCopy[]>([]);
  const [dialog, setDialog] = useState<{ retry?: TodoCopy }>();
  const trigger = useRef<HTMLButtonElement>(null);
  const mutation = useRef(0);
  const online = connection === "online";

  useEffect(() => {
    if (!online) return;
    let active = true;
    const version = mutation.current;
    void rpc<TodoCopy[]>("todo.listCopies", { todoId: todo.id }).then((result) => {
      if (active && version === mutation.current) setCopies(result);
    }).catch(() => {});
    return () => { active = false; };
  }, [online, rpc, todo.id]);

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
      if (latest) setCopies(latest);
      throw error;
    }
  }

  return (
    <div className="todo-prerequisites">
      <button ref={trigger} className="ghost-button" type="button" disabled={!online}
        onClick={() => setDialog({})}>{t("发布副本")}</button>
      {copies.map((copy) => (
        <button key={`${copy.spaceId}/${copy.projectId}`} className="ghost-button" type="button" disabled={!online}
          onClick={() => copy.sharedTodoId ? open(copy) : setDialog({ retry: copy })}>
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

  async function confirm(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!online || !target || submitting.current) return;
    if (existing?.sharedTodoId) {
      onClose();
      onOpen(existing);
      return;
    }
    if (!pending && !title.trim()) return;
    submitting.current = true;
    setBusy(true);
    setError("");
    try {
      await onPublish({
        todoId: todo.id, spaceId: target.spaceId, projectId: target.projectId,
        fields: pending ?? {
          title: title.trim(),
          description: includeDescription ? description : "",
          doneWhen: includeDoneWhen ? doneWhen : "",
          evidenceLinks: links.split(/\r?\n/).map((link) => link.trim()).filter(Boolean),
        },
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
          disabled={!online || busy || !target || (!recorded && !title.trim())}>
          {t(existing?.sharedTodoId ? "打开共享副本" : pending ? "重试发布" : "确认发布")}
        </button>
      </>}>
      <form id={formId} className="capture-body" onSubmit={(event) => void confirm(event)}>
        {retry && target ? (
          <p className="capture-sharing-note" role="status">{t("此 Todo 将对「{0}」的空间成员可见。", target.spaceName)}</p>
        ) : <SharedProjectPicker idPrefix="publish-copy" target={target} busy={busy} onTarget={setTarget} />}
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
            onChange={(event) => setLinks(event.target.value)} />
        </>}
        {error ? <p className="todo-inline-error" role="alert">{error}</p> : null}
      </form>
    </Modal>
  );
}
