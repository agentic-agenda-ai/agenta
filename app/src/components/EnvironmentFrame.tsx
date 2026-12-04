import { useEffect, useId, useState, type ReactNode } from "react";
import { t } from "../lib/i18n";
import { useApp } from "../state";
import { Modal } from "./ui";

const connectionErrors: Record<string, string> = {
  invalidHost: "请输入有效的 SSH 别名或 user@host。",
  invalidPort: "agentad 端口必须是 1 到 65535 之间的整数。",
  sshFailed: "无法建立 SSH 连接。请检查 SSH 配置、已知主机、密钥，以及远端用户的默认 Agenta 目录。",
  healthFailed: "远端 agentad 鉴权检查失败。请确认它已在指定端口的回环地址上运行。",
  localHealthFailed: "本机 agentad 鉴权检查失败。",
  switchBusy: "已有连接切换正在进行。",
};

export function EnvironmentFrame({ children, capture }: { children: ReactNode; capture: boolean }) {
  const { connection, loading } = useApp();
  const [remote, setRemote] = useState<AgentaSshTarget | null>(null);
  const [editing, setEditing] = useState(false);
  const [host, setHost] = useState("");
  const [port, setPort] = useState("4719");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const formId = useId();
  const bridge = window.agenta;
  const isRemote = Boolean(bridge?.remotePort);

  useEffect(() => {
    if (isRemote) void bridge?.getEnvironment().then(setRemote).catch(() => {});
  }, [bridge, isRemote]);

  if (!bridge?.switchEnvironment || (capture && !isRemote)) return children;

  async function switchTo(target: AgentaSshTarget | null) {
    if (busy || !bridge) return;
    setBusy(true);
    setError("");
    try {
      const failure = await bridge.switchEnvironment(target);
      if (failure) setError(connectionErrors[failure] ?? connectionErrors.sshFailed);
    } catch {
      setError(connectionErrors.sshFailed);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="environment-frame">
      <div className={`environment-bar${capture ? " capture-environment-bar" : ""}`}>
        <span className="environment-status" data-connection={connection} role="status">
          <strong>{isRemote ? t("SSH 远端") : t("本机")}</strong>
          {remote && <span title={remote.host}>{remote.host} · {remote.port}</span>}
          {isRemote && connection !== "online" && <span>{t(loading && connection === "connecting" ? "正在连接…" : "已断开")}</span>}
        </span>
        {!capture && (
          <>
            {error && !editing && <span className="environment-error" role="alert">{t(error)}</span>}
            {isRemote && <button className="ghost-button" disabled={busy} onClick={() => void switchTo(null)}>{t("返回本机")}</button>}
            <button className="ghost-button" disabled={busy} onClick={() => {
              setHost(remote?.host ?? "");
              setPort(String(remote?.port ?? 4719));
              setError("");
              setEditing(true);
            }}>{t("连接设置")}</button>
          </>
        )}
      </div>
      <div className="environment-content">{children}</div>
      {editing && (
        <Modal title={t("连接 SSH 远端")} onClose={() => { if (!busy) setEditing(false); }} width={460} footer={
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
              <input className="text-input" value={host} onChange={(event) => setHost(event.target.value)}
                required autoFocus disabled={busy} spellCheck={false} autoComplete="off" />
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
