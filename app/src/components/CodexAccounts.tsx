import { CircleUserRoundIcon, FolderOpenIcon, PlusIcon } from "lucide-react";
import { useId, useState } from "react";
import { t } from "../lib/i18n";
import type { AddCodexAccountParams, CodexAccount } from "../protocol";
import { useApp } from "../state";
import { ChoiceSelect } from "./ChoiceControls";
import { Modal } from "./ui";

export function CodexAccountSelect({ value, onChange, disabled, showAdd = false }: {
  value: string;
  onChange: (id: string, account?: CodexAccount) => void;
  disabled?: boolean;
  showAdd?: boolean;
}) {
  const { bootstrap, connection } = useApp();
  const [adding, setAdding] = useState(false);
  const accounts = bootstrap?.codexAccounts ?? [];
  return (
    <>
      <ChoiceSelect aria-label={t("Codex 账号")} className="codex-account-select"
        value={value} disabled={disabled}
        options={[
          { value: "", label: t("默认账号"), icon: <CircleUserRoundIcon size={15} /> },
          ...accounts.map((account) => ({
            value: account.id, label: account.name, detail: account.home, icon: <CircleUserRoundIcon size={15} />,
          })),
        ]}
        actions={showAdd ? [] : [{ id: "add-account", label: t("添加 Codex 账号…"), icon: <PlusIcon size={15} />,
          disabled: connection !== "online", onSelect: () => setAdding(true) }]}
        onChange={(id) => onChange(id, accounts.find((account) => account.id === id))} />
      {showAdd ? (
        <button type="button" className="catalog-refresh codex-add-account" onClick={() => setAdding(true)}
          disabled={disabled || connection !== "online"}>
          <PlusIcon size={14} aria-hidden="true" />{t("添加账号")}
        </button>
      ) : null}
      {adding ? <AddCodexAccountDialog onClose={() => setAdding(false)} onAdded={(account) => {
        setAdding(false);
        onChange(account.id, account);
      }} /> : null}
    </>
  );
}

function AddCodexAccountDialog({ onClose, onAdded }: {
  onClose: () => void; onAdded: (account: CodexAccount) => void;
}) {
  const { rpc, connection } = useApp();
  const id = useId();
  const [name, setName] = useState("");
  const [home, setHome] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const canAdd = !busy && connection === "online" && !!name.trim() && !!home.trim();

  async function add() {
    if (!canAdd) return;
    setBusy(true);
    setError("");
    try {
      const account = await rpc<CodexAccount>("codexAccount.add", {
        name: name.trim(), home: home.trim(),
      } satisfies AddCodexAccountParams, { quiet: true });
      onAdded(account);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      setBusy(false);
    }
  }

  async function pick() {
    try {
      const path = await window.agenta?.pickDirectory?.();
      if (path) setHome(path);
    } catch (cause) {
      setError(String(cause));
    }
  }

  return (
    <Modal title={t("添加 Codex 账号")} width={470} initialFocus={`[id="${id}-name"]`}
      onClose={() => { if (!busy) onClose(); }}
      footer={<>
        <button className="ghost-button" type="button" onClick={onClose} disabled={busy}>{t("取消")}</button>
        <button className="primary-button" type="submit" form={id} disabled={!canAdd}>
          {t(busy ? "正在验证登录…" : "验证并添加")}
        </button>
      </>}>
      <form id={id} className="codex-account-form" onSubmit={(event) => { event.preventDefault(); void add(); }}>
        <p className="settings-row-meta">{t("选择已登录的独立 CODEX_HOME 目录。Agenta 只保存目录、别名和模型信息，登录凭据保留在原目录。")}</p>
        <div>
          <label className="field-label" htmlFor={`${id}-name`}>{t("账号别名")}</label>
          <input id={`${id}-name`} className="text-input" value={name} disabled={busy} maxLength={48}
            placeholder={t("例如：工作账号")} onChange={(event) => setName(event.target.value)} />
        </div>
        <div>
          <label className="field-label" htmlFor={`${id}-home`}>{t("Codex 目录")}</label>
          <div className="catalog-choice-line">
            <input id={`${id}-home`} className="text-input" spellCheck={false} autoComplete="off" value={home}
              placeholder="~/.codex-work" onChange={(event) => setHome(event.target.value)} disabled={busy} />
            {window.agenta?.pickDirectory && !window.agenta.remoteId ? (
              <button type="button" className="catalog-refresh" data-tooltip={t("选择目录")} aria-label={t("选择目录")}
                disabled={busy} onClick={() => void pick()}><FolderOpenIcon size={16} /></button>
            ) : null}
          </div>
        </div>
        <p className="settings-row-meta">{t("还没有独立账号目录？在终端为新目录登录后再添加。")}</p>
        <pre className="account-login-example">{[
          'mkdir \\',
          '  -p \\',
          '  "$HOME/.codex-work"',
          'CODEX_HOME="$HOME/.codex-work" \\',
          '  codex \\',
          '  -c \'cli_auth_credentials_store="file"\' \\',
          '  login',
        ].join("\n")}</pre>
        {error ? <span role="alert" className="runtime-env-error">{error}</span> : null}
      </form>
    </Modal>
  );
}
