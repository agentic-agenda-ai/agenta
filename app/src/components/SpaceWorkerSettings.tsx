import { useEffect, useState } from "react";
import { runtimeLabel, sessionStatusLabel } from "../lib/format";
import { t } from "../lib/i18n";
import type {
  Agent,
  SpaceWorkerConnectParams,
  SpaceWorkerConnection,
  SpaceWorkerConnectionStatus,
  SpaceWorkerPublishParams,
  SpaceWorkerRespondParams,
  SpaceWorkerRunStatus,
} from "../protocol";
import { useApp } from "../state";
import { ChoiceSelect } from "./ChoiceControls";
import { SettingsStatus } from "./SettingsPage";

const connectionLabels: Record<SpaceWorkerConnectionStatus, string> = {
  online: "在线",
  reconnecting: "正在连接协作空间服务器",
  paused: "连接已暂停",
  revoked: "共享已撤销",
  disconnected: "已停止共享",
};

const runLabels: Record<SpaceWorkerRunStatus, string> = {
  pending: "等你确认开工",
  starting: "正在启动",
  running: "本机执行中",
  ready: "等你确认结果",
  sending: "正在回传",
  published: "已回传，待空间验收",
  failed: "执行已结束",
  lease_lost: "租约已失效",
};

export function SpaceWorkerSettings({ agent, onOpenSession }: {
  agent: Agent;
  onOpenSession: (sessionId: string) => void;
}) {
  const { bootstrap, connection, onEvent, rpc } = useApp();
  const [shares, setShares] = useState<SpaceWorkerConnection[]>([]);
  const [invite, setInvite] = useState("");
  const [scope, setScope] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const workspaces = bootstrap?.workspaces ?? [];
  const local = agent.permissions.allowedMachines.includes("local");
  const workspace = workspaces.find((item) => item.id === scope);
  let source = "";
  try {
    const url = new URL(invite.trim());
    if ((url.protocol === "https:" || url.protocol === "http:")
      && /^\/spaces\/[\w-]+\/agent-accept$/.test(url.pathname)
      && url.hash && !url.username && !url.password && !url.search) {
      source = url.origin + url.pathname.slice(0, -"/agent-accept".length);
    }
  } catch {
    // A partially entered invite has no displayable origin.
  }

  useEffect(() => {
    if (connection !== "online") return;
    let requestNumber = 0;
    const refresh = () => {
      const request = ++requestNumber;
      void rpc<SpaceWorkerConnection[]>("spaceWorker.list").then((next) => {
        if (request === requestNumber) setShares(next);
      }).catch(() => {});
    };
    const unsubscribe = onEvent((event) => {
      if (event.type === "spaceWorkerChanged") refresh();
    });
    refresh();
    return () => {
      ++requestNumber;
      unsubscribe();
    };
  }, [connection, onEvent, rpc]);

  async function connect(event: React.FormEvent) {
    event.preventDefault();
    if (!local || !source || (!workspace && scope !== "scratch")) return;
    setSubmitting(true);
    try {
      const params: SpaceWorkerConnectParams = {
        inviteUrl: invite.trim(),
        agentId: agent.id,
        workspaceId: workspace?.id ?? null,
      };
      await rpc("spaceWorker.connect", params);
      setInvite("");
      setScope("");
    } catch {
      // The RPC reports the failure.
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="settings-entity-block">
      <h3>{t("协作空间共享")}</h3>
      <p className="settings-row-meta">{t("使用可信空间提供的 Agent 邀请。每条任务由你确认后在本机执行，结果由你确认后发给该空间。")}</p>
      <form className="space-worker-fields" onSubmit={(event) => void connect(event)}>
        <label className="field-label" htmlFor="space-worker-invite">{t("Agent 邀请链接")}</label>
        <input
          className="text-input"
          id="space-worker-invite"
          type="password"
          value={invite}
          onChange={(event) => setInvite(event.target.value)}
          autoComplete="off"
          spellCheck={false}
          maxLength={2048}
          disabled={!local || submitting}
        />
        {source ? <div className="settings-detail-text">{source}</div> : null}
        <label className="field-label" id="space-worker-directory">{t("允许的工作目录")}</label>
        <ChoiceSelect
          aria-labelledby="space-worker-directory"
          value={scope}
          options={[
            { value: "", label: t("选择工作目录") },
            { value: "scratch", label: t("为每次任务创建独立临时目录") },
            ...workspaces.map((item) => ({ value: item.id, label: `${item.name} · ${item.path}` })),
          ]}
          onChange={setScope}
          disabled={!local || submitting}
        />
        {!local ? <div className="settings-row-meta">{t("此 Agent 未授权在本机运行。")}</div> : null}
        <div>
          <button className="primary-button" type="submit" disabled={!local || submitting || connection !== "online" || !source || (!workspace && scope !== "scratch")}>
            {t(submitting ? "接入中…" : "接入协作空间")}
          </button>
        </div>
      </form>
      {shares.filter((share) => share.agentId === agent.id).map((share) => (
        <WorkerConnection key={`${share.id}/${share.run?.runId ?? ""}`} share={share} onOpenSession={onOpenSession} />
      ))}
    </div>
  );
}

function WorkerConnection({ share, onOpenSession }: {
  share: SpaceWorkerConnection;
  onOpenSession: (sessionId: string) => void;
}) {
  const { bootstrap, connection, rpc } = useApp();
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState("");
  const run = share.run;
  const session = bootstrap?.sessions.find((entry) => entry.id === run?.sessionId);
  const enabled = !busy && connection === "online";

  async function action(method: string, params: unknown) {
    setBusy(true);
    try {
      await rpc(method, params);
    } catch {
      // The RPC reports the failure.
    } finally {
      setBusy(false);
    }
  }

  function respond(accept: boolean) {
    if (!run) return;
    const params: SpaceWorkerRespondParams = { connectionId: share.id, runId: run.runId, accept };
    void action("spaceWorker.respond", params);
  }

  function publish() {
    if (!run) return;
    const params: SpaceWorkerPublishParams = { connectionId: share.id, runId: run.runId, result: result.trim() };
    void action("spaceWorker.publish", params);
  }

  return (
    <div className="settings-entity-block">
      <div className="agent-setting-action">
        <strong className="settings-detail-text">{share.source}</strong>
        <SettingsStatus tone={share.status === "online" ? "ok" : share.status === "paused" ? "warn" : "off"}>
          {t(connectionLabels[share.status])}
        </SettingsStatus>
      </div>
      <dl className="settings-data">
        <dt>{t("本机执行范围")}</dt>
        <dd>{share.workspacePath ?? t("独立临时目录")}</dd>
        <dt>{t("运行时")}</dt>
        <dd>{runtimeLabel[share.runtime]}</dd>
      </dl>
      {run ? (
        <div className="settings-entity-block space-worker-fields">
          <strong className="settings-detail-text">{run.title}</strong>
          <div className="settings-row-meta">
            {t(runLabels[run.status])}
            {session && run.status === "running" ? ` · ${t(sessionStatusLabel[session.status])}` : ""}
          </div>
          {run.description ? <section><div className="field-label">{t("目标")}</div><div className="settings-detail-text">{run.description}</div></section> : null}
          {run.doneWhen ? <section><div className="field-label">{t("完成标准")}</div><div className="settings-detail-text">{run.doneWhen}</div></section> : null}
          {run.problem ? <div className="settings-row-meta" role="status">{t(run.problem)}</div> : null}
          {run.status === "pending" ? (
            <div className="agent-setting-action">
              <button className="primary-button" disabled={!enabled || share.status !== "online"} onClick={() => respond(true)}>{t("确认在本机开工")}</button>
              <button className="ghost-button" disabled={!enabled} onClick={() => respond(false)}>{t("拒绝任务")}</button>
            </div>
          ) : null}
          {session ? (
            <div><button className="ghost-button" onClick={() => onOpenSession(session.id)}>{t("打开本机会话")}</button></div>
          ) : null}
          {run.status === "ready" ? (
            <div className="space-worker-fields">
              <label className="field-label" htmlFor={`worker-result-${share.id}`}>{t("回传给此空间的结果")}</label>
              <textarea
                className="textarea"
                id={`worker-result-${share.id}`}
                value={result}
                maxLength={4000}
                onChange={(event) => setResult(event.target.value)}
              />
              <div className="agent-setting-action">
                {run.summary ? <button className="ghost-button" disabled={!enabled} onClick={() => setResult(run.summary ?? "")}>{t("使用会话摘要")}</button> : null}
                <button className="primary-button" disabled={!enabled || !result.trim() || share.status === "paused"} onClick={publish}>{t("确认回传结果")}</button>
              </div>
            </div>
          ) : null}
        </div>
      ) : null}
      {share.status === "paused" ? (
        <button className="ghost-button" disabled={!enabled} onClick={() => void action("spaceWorker.resume", { connectionId: share.id })}>{t("重试连接")}</button>
      ) : null}
      {share.status !== "disconnected" && share.status !== "revoked" ? (
        <button className="ghost-button" disabled={!enabled} onClick={() => {
          if (window.confirm(t("停止共享会结束当前空间任务的本机运行。确定停止共享？"))) {
            void action("spaceWorker.disconnect", { connectionId: share.id });
          }
        }}>{t("停止共享")}</button>
      ) : null}
    </div>
  );
}
