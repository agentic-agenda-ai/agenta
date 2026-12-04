import { useRef, useState, type FormEvent, type RefObject } from "react";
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
  const formId = "join-space-form";

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const field = input.current;
    if (!field || joining) return;
    setJoining(true);
    setError("");
    try {
      const result = await join(field.value.trim());
      field.value = "";
      onJoined(result);
    } catch (error) {
      setError(error instanceof Error ? t(error.message) : t("加入失败，请检查邀请链接后重试。"));
    } finally {
      setJoining(false);
    }
  }

  return (
    <Modal title={t("加入空间")} width={440} initialFocus="input" returnFocus={returnFocus}
      onClose={() => { if (!joining) onClose(); }}
      footer={<>
        <button className="ghost-button" type="button" disabled={joining} onClick={onClose}>{t("取消")}</button>
        <button className="primary-button" type="submit" form={formId} disabled={joining}>{joining ? t("正在加入…") : t("加入")}</button>
      </>}>
      <form id={formId} onSubmit={(event) => void submit(event)}>
        <label htmlFor="join-space-invite" className="field-label">{t("成员邀请链接")}</label>
        <input id="join-space-invite" ref={input} className="text-input" type="password" autoComplete="off"
          spellCheck={false} required disabled={joining} onChange={() => setError("")} />
        {error ? <p className="todo-inline-error" role="alert">{error}</p> : null}
      </form>
    </Modal>
  );
}
