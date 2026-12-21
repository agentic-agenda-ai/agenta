import { ArrowLeftIcon, PlugIcon } from "lucide-react";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { flushConversationDrafts } from "../lib/conversation-drafts";
import { t } from "../lib/i18n";
import { useApp } from "../state";
import { AgentaWordmark } from "./Brand";
import { Modal } from "./ui";

const connectionErrors: Record<string, string> = {
  invalidHost: "请输入有效的 SSH 别名或 user@host。",
  invalidPort: "agentad 端口必须是 1 到 65535 之间的整数。",
  sshFailed: "无法建立 SSH 连接。请检查 SSH 配置、已知主机、密钥，以及远端用户的默认 Agenta 目录。",
  healthFailed: "远端 agentad 鉴权检查失败。请确认它已在指定端口的回环地址上运行。",
  localHealthFailed: "本机 agentad 鉴权检查失败。",
  environmentIdMissing: "远端 agentad 未提供环境标识，请先更新远端 agentad。",
  environmentMismatch: "远端环境标识已变化。已停止重连并保留当前会话。",
  draftSaveFailed: "草稿保存失败。当前窗口仍可编辑，请保存后重试。",
  switchBusy: "已有连接切换正在进行。",
};

export function EnvironmentFrame({ children, capture = false, toolbar }: {
  children: ReactNode;
  capture?: boolean;
  toolbar?: { quickCapture: ReactNode; search?: ReactNode; activity?: ReactNode; inert: boolean };
}) {
  const { connection, loading } = useApp();
  const [remote, setRemote] = useState<AgentaRemoteStatus | null>(null);
  const [editing, setEditing] = useState(false);
  const [host, setHost] = useState("");
  const [port, setPort] = useState("4719");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const settingsButton = useRef<HTMLButtonElement>(null);
  const formId = useId();
  const bridge = window.agenta;
  const canSwitch = bridge?.switchEnvironment !== undefined;
  const isRemote = Boolean(bridge?.remoteId);

  useEffect(() => {
    if (!isRemote || !bridge) return;
    let active = true;
    let receivedUpdate = false;
    const off = bridge.onEnvironmentChanged((status) => {
      receivedUpdate = true;
      setRemote(status);
    });
    void bridge.getEnvironment().then((status) => {
      if (active && !receivedUpdate) setRemote(status);
    }).catch(() => {});
    return () => {
      active = false;
      off();
    };
  }, [bridge, isRemote]);

  useEffect(() => bridge?.onFlushDrafts?.(flushConversationDrafts), [bridge]);

  if (capture ? !isRemote : !canSwitch && !toolbar) return children;

  async function switchTo(target: AgentaSshTarget | null) {
    if (busy || !bridge) return;
    setBusy(true);
    setError("");
    try {
      const failure = await bridge.switchEnvironment(target);
      if (failure) setError(connectionErrors[failure] ?? connectionErrors.sshFailed);
      else setEditing(false);
    } catch {
      setError(connectionErrors.sshFailed);
    } finally {
      setBusy(false);
    }
  }

  const remoteMessage = remote?.phase === "failed"
    ? t(connectionErrors[remote.error] ?? connectionErrors.sshFailed)
    : remote?.phase === "backoff"
      ? t("SSH 重连将在约 {0} 秒后重试", Math.max(1, Math.ceil((remote.retryAt - Date.now()) / 1000)))
      : isRemote && connection !== "online"
        ? t(loading && !remote ? "正在连接…" : "正在重连 SSH 远端…")
        : null;

  return (
    <div className="environment-frame">
      <div className={`environment-bar${capture ? " capture-environment-bar" : canSwitch ? " desktop-environment-bar" : ""}`}
        data-connection={connection} inert={toolbar?.inert || editing}>
        <div className="environment-identity">
          {!capture && <AgentaWordmark className="brand" />}
          {canSwitch && isRemote && (
            <span className="environment-status" role="status">
              <strong>{t("SSH 远端")}</strong>
              {remote && <span className="environment-host" data-tooltip={remote.host}>{remote.host} · {remote.port}</span>}
              {remoteMessage && <span>{remoteMessage}</span>}
            </span>
          )}
          {canSwitch && isRemote && connection !== "online" && remote?.phase !== "connecting" && (
            <button className="ghost-button" disabled={busy} onClick={() => void bridge.retryEnvironment()}>{t("立即重试")}</button>
          )}
        </div>
        {(toolbar?.activity || toolbar?.search || toolbar?.quickCapture || (canSwitch && !capture)) && (
          <div className="environment-actions">
            {toolbar?.activity}
            {toolbar?.search}
            {toolbar?.quickCapture}
            {canSwitch && !capture && (
              <>
                {error && !editing && <span className="environment-error" role="alert">{t(error)}</span>}
                {isRemote && <button className="ghost-button environment-connect-action" disabled={busy}
                  aria-label={t("返回本机")} data-tooltip={t("返回本机")} onClick={() => void switchTo(null)}>
                  <ArrowLeftIcon size={13.5} strokeWidth={1.85} aria-hidden="true" /><span>{t("返回本机")}</span>
                </button>}
                <button ref={settingsButton} className="ghost-button environment-connect-action" disabled={busy}
                  aria-label={t("连接设置")} data-tooltip={t("连接设置")} onClick={() => {
                  setHost(remote?.host ?? "");
                  setPort(String(remote?.port ?? 4719));
                  setError("");
                  setEditing(true);
                }}><PlugIcon size={13.5} strokeWidth={1.85} aria-hidden="true" /><span>{t("连接设置")}</span></button>
              </>
            )}
          </div>
        )}
      </div>
      <div className="environment-content" inert={editing || busy}>{children}</div>
      {editing && (
        <Modal title={t("连接 SSH 远端")} onClose={() => { if (!busy) setEditing(false); }} width={460}
          initialFocus="input[name=host]" returnFocus={settingsButton} footer={
          <button type="submit" form={formId} className="primary-button" disabled={busy}>
            {t(busy ? "正在连接…" : "连接")}
          </button>
        }>
          <form id={formId} className="environment-form" onSubmit={(event) => {
            event.preventDefault();
            void switchTo({ host: host.trim(), port: Number(port) });
          }}>
            <label>
              <span className="field-label">{t("SSH 别名或 user@host")}</span>
              <input className="text-input" name="host" value={host} onChange={(event) => setHost(event.target.value)}
                required disabled={busy} spellCheck={false} autoComplete="off" />
            </label>
            <label>
              <span className="field-label">{t("远端 agentad 端口")}</span>
              <input className="text-input" type="number" min={1} max={65535} step={1} value={port}
                onChange={(event) => setPort(event.target.value)} required disabled={busy} />
            </label>
            <p>{t("使用 Mac 上的 OpenSSH 配置和已知主机记录。请先在远端启动 agentad。")}</p>
            {error && <p className="environment-error" role="alert">{t(error)}</p>}
          </form>
        </Modal>
      )}
    </div>
  );
}
