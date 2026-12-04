import { useLayoutEffect, useRef, useState, type FormEvent, type RefObject } from "react";
import { t } from "../lib/i18n";
import type { JoinSpaceResult } from "../protocol/JoinSpaceResult";
import { Modal } from "./ui";

export function JoinSpaceDialog({ onClose, onJoined, join, returnFocus }: {
  onClose: () => void;
  onJoined: (result: JoinSpaceResult) => void;
  join: (inviteUrl: string) => Promise<JoinSpaceResult>;
  returnFocus: RefObject<HTMLButtonElement | null>;
}) {
  const input = useRef<HTMLInputElement>(null);
  const [error, setError] = useState("");
  const [joining, setJoining] = useState(false);
  const [showLink, setShowLink] = useState(false);
  const pending = useRef(false);
  const formId = "join-space-form";

  useLayoutEffect(() => {
    if (error && !joining) input.current?.focus();
  }, [error, joining]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const field = input.current;
    if (!field || pending.current) return;
    const link = field.value.trim();
    if (!link) {
      setError(t("请输入有效的协作空间成员邀请链接。"));
      return;
    }
    pending.current = true;
    setJoining(true);
    setError("");
    try {
      const result = await join(link);
      field.value = "";
      onJoined(result);
    } catch (error) {
      setError(error instanceof Error ? t(error.message) : t("加入失败，请检查邀请链接后重试。"));
    } finally {
      pending.current = false;
      setJoining(false);
    }
  }

  return (
    <Modal title={t("加入空间")} width={440} initialFocus="input" returnFocus={returnFocus}
      onClose={() => { if (!pending.current) onClose(); }}
      footer={<>
        <button className="ghost-button" type="button" disabled={joining} onClick={onClose}>{t("取消")}</button>
        <button className="primary-button" type="submit" form={formId} disabled={joining}>{joining ? t("正在加入…") : t("加入")}</button>
      </>}>
      <form id={formId} onSubmit={(event) => void submit(event)}>
        <label htmlFor="join-space-invite" className="field-label">{t("成员邀请链接")}</label>
        <input id="join-space-invite" ref={input} className="text-input" type={showLink && !joining ? "text" : "password"}
          autoComplete="off" spellCheck={false} required readOnly={joining} autoCapitalize="off"
          aria-invalid={Boolean(error)} aria-describedby={error ? "join-space-error" : undefined} onChange={() => setError("")} />
        <button type="button" className="ghost-button" aria-pressed={showLink} disabled={joining}
          onClick={() => setShowLink(!showLink)}>{t("显示邀请链接")}</button>
        {error ? <p id="join-space-error" className="todo-inline-error" role="alert">{error}</p> : null}
      </form>
    </Modal>
  );
}
