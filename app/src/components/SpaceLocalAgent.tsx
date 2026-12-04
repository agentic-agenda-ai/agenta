import { useId, useRef, useState, type FormEvent } from "react";
import { createPortal } from "react-dom";
import { t } from "../lib/i18n";
import type { SpaceWorkerConnectParams, SpaceWorkerConnection } from "../protocol";
import { useApp } from "../state";
import { ChoiceSelect } from "./ChoiceControls";
import { SpaceWorkerDirectorySelect, useSpaceWorkerConnections, WorkerConnection, type WorkerResultDraft } from "./SpaceWorkerSettings";
import { Modal } from "./ui";

function isLocalDesktop() {
  return window.agenta && !window.agenta.remoteId;
}

function belongsToSpace(share: SpaceWorkerConnection, spaceId: string) {
  return URL.canParse(share.source) && new URL(share.source).pathname === `/spaces/${spaceId}`;
}

type ConnectProps = {
  spaceId: string;
  disabled?: boolean;
  onConnected?: () => void | Promise<void>;
};

export function ConnectSpaceAgentButton(props: ConnectProps) {
  if (!isLocalDesktop() || !props.spaceId) return null;
  return <LocalAgentConnect key={props.spaceId} {...props} />;
}

const connecting = new Set<string>();

function LocalAgentConnect({ spaceId, disabled = false, onConnected }: ConnectProps) {
  const { bootstrap, connection, rpc, toast } = useApp();
  const [open, setOpen] = useState(false);
  const [agentId, setAgentId] = useState("");
  const [scope, setScope] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const inFlight = useRef(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const agentField = useId();
  const formId = useId();
  const agents = (bootstrap?.agents ?? []).filter((agent) => agent.permissions.allowedMachines.includes("local"));
  const workspaces = bootstrap?.workspaces ?? [];
  const agent = agents.find((entry) => entry.id === agentId);
  const workspace = workspaces.find((entry) => entry.id === scope);
  const locked = disabled || connection !== "online" || busy;

  function close() {
    if (inFlight.current) return;
    setOpen(false);
    setAgentId("");
    setScope("");
    setError("");
  }

  async function connect(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (locked || inFlight.current || !agent || (!workspace && scope !== "scratch")) return;
    const key = `${spaceId}/${agent.id}`;
    if (connecting.has(key)) {
      setError("接入中…");
      return;
    }
    connecting.add(key);
    inFlight.current = true;
    setBusy(true);
    setError("");
    try {
      const shares = await rpc<SpaceWorkerConnection[]>("spaceWorker.list");
      if (shares.some((share) => belongsToSpace(share, spaceId) && share.agentId === agent.id
        && share.status !== "disconnected" && share.status !== "revoked")) {
        setError("该 Agent 已接入此协作空间");
        return;
      }
      // Pass the invitation directly to the daemon. It redeems the fragment as a bearer.
      const { url } = await rpc<{ url: string }>("space.agentInvite", { spaceId });
      if (!URL.canParse(url) || new URL(url).pathname !== `/spaces/${spaceId}/agent-accept`) {
        setError("接入协作空间失败");
        return;
      }
      const params: SpaceWorkerConnectParams = { inviteUrl: url, agentId: agent.id, workspaceId: workspace?.id ?? null };
      await rpc("spaceWorker.connect", params);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "接入协作空间失败");
      return;
    } finally {
      connecting.delete(key);
      inFlight.current = false;
      setBusy(false);
    }
    close();
    await Promise.resolve().then(onConnected).catch(() => toast(t("请刷新空间后重试。"), "error"));
  }

  return (
    <>
      <button ref={trigger} className="ghost-button" type="button" disabled={locked} onClick={() => setOpen(true)}>
        {t("接入我的 Agent")}
      </button>
      {open ? createPortal(
        <Modal title={t("接入我的 Agent")} onClose={close} initialFocus="select" returnFocus={trigger} footer={
          <>
            <button className="ghost-button" type="button" disabled={busy} onClick={close}>{t("取消")}</button>
            <button className="primary-button" type="submit" form={formId}
              disabled={locked || !agent || (!workspace && scope !== "scratch")}>
              {t(busy ? "接入中…" : "接入协作空间")}
            </button>
          </>
        }>
          <form id={formId} className="space-worker-fields" onSubmit={(event) => void connect(event)} aria-busy={busy}>
            <label className="field-label" htmlFor={agentField}>{t("Agent")}</label>
            <ChoiceSelect id={agentField} disabled={locked || !agents.length} value={agent?.id ?? ""}
              options={[
                { value: "", label: t(agents.length ? "选择 Agent" : "没有可用的 Agent") },
                ...agents.map((entry) => ({ value: entry.id, label: entry.name })),
              ]}
              onChange={(id) => { setAgentId(id); setScope(""); setError(""); }} />
            <SpaceWorkerDirectorySelect value={scope} workspaces={workspaces}
              disabled={locked || !agent} onChange={(value) => { setScope(value); setError(""); }} />
            {error ? <div className="todo-inline-error" role="alert">{t(error)}</div> : null}
          </form>
        </Modal>,
        document.body,
      ) : null}
    </>
  );
}

type RunProps = {
  spaceId: string;
  runId: string;
  disabled?: boolean;
  onOpenSession: (sessionId: string) => void;
  onUpdated?: () => void | Promise<void>;
  resultDraft?: WorkerResultDraft;
};

export function SpaceLocalRun(props: RunProps) {
  if (!isLocalDesktop() || !props.spaceId || !props.runId) return null;
  return <LocalRun {...props} />;
}

function LocalRun({ spaceId, runId, disabled, onOpenSession, onUpdated, resultDraft }: RunProps) {
  const shares = useSpaceWorkerConnections();
  const matches = shares.filter((share) => share.run?.runId === runId && belongsToSpace(share, spaceId));
  if (matches.length !== 1) return null;
  const [share] = matches;
  return <WorkerConnection key={`${share.id}/${runId}`} share={share} runOnly disabled={disabled}
    onOpenSession={onOpenSession} onUpdated={onUpdated} resultDraft={resultDraft} />;
}
