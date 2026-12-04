import { useRef, useState, type FormEvent, type RefObject } from "react";
import { t } from "../lib/i18n";
import { Modal } from "./ui";

function memberInvite(raw: string): URL | undefined {
  const value = raw.trim();
  if (!URL.canParse(value)) return;
  const url = new URL(value);
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) return;
  const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
  if (url.username || url.password || !url.hash.slice(1) || !url.pathname.startsWith("/spaces/")) return;
  if (!uuid.test(url.pathname.slice("/spaces/".length))) return;
  const query = [...url.searchParams.entries()];
  if (query.length && (query.length !== 1 || query[0][0] !== "project" || !uuid.test(query[0][1]))) return;
  return url;
}

export function JoinSpaceDialog({ onClose, returnFocus }: {
  onClose: () => void;
  returnFocus: RefObject<HTMLButtonElement | null>;
}) {
  const input = useRef<HTMLInputElement>(null);
  const [error, setError] = useState("");
  const [opening, setOpening] = useState(false);
  const formId = "join-space-form";

  async function openInvite(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const field = input.current;
    if (!field || opening || !window.agenta?.openExternal) return;
    const invite = memberInvite(field.value);
    if (!invite) {
      setError(t("请输入有效的协作空间成员邀请链接。"));
      field.focus();
      return;
    }
    field.value = "";
    setOpening(true);
    setError("");
    try {
      await window.agenta.openExternal(invite.href);
      onClose();
    } catch {
      setError(t("打开邀请失败，请重新粘贴链接。"));
    } finally {
      setOpening(false);
    }
  }

  return (
    <Modal title={t("加入空间")} width={440} initialFocus="input" returnFocus={returnFocus}
      onClose={() => { if (!opening) onClose(); }}
      footer={<>
        <button className="ghost-button" type="button" disabled={opening} onClick={onClose}>{t("取消")}</button>
        <button className="primary-button" type="submit" form={formId} disabled={opening}>{t("打开邀请")}</button>
      </>}>
      <form id={formId} onSubmit={(event) => void openInvite(event)}>
        <label htmlFor="join-space-invite" className="field-label">{t("成员邀请链接")}</label>
        <input id="join-space-invite" ref={input} className="text-input" type="password" autoComplete="off"
          spellCheck={false} required disabled={opening} onChange={() => setError("")} />
        {error ? <p className="todo-inline-error" role="alert">{error}</p> : null}
      </form>
    </Modal>
  );
}
