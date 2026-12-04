import { useEffect, useId, useRef, useState } from "react";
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
  Workspace,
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
  const { bootstrap, connection, rpc } = useApp();
  const shares = useSpaceWorkerConnections();
  const [invite, setInvite] = useState("");
  const [scope, setScope] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const workspaces = bootstrap?.workspaces ?? [];
  const local = agent.permissions.allowedMachines.includes("local");
  const workspace = workspaces.find((item) => item.id === scope);
  let source = "";
  let projectId: string | undefined;
  try {
    const url = new URL(invite.trim());
    if ((url.protocol === "https:" || url.protocol === "http:")
      && /^\/spaces\/[\w-]+\/agent-accept$/.test(url.pathname)
      && url.hash && !url.username && !url.password
      && (!url.search || /^\?project=[\w-]+$/.test(url.search))) {
      projectId = url.searchParams.get("project") ?? undefined;
      source = url.origin + url.pathname.slice(0, -"/agent-accept".length);
    }
  } catch {
    // A partially entered invite has no displayable origin.
  }

  async function connect(event: React.FormEvent) {
    event.preventDefault();
    if (!local || !source || submitting || connection !== "online" || (!workspace && scope !== "scratch")) return;
    setSubmitting(true);
    try {
      const params = {
        inviteUrl: invite.trim(),
        agentId: agent.id,
        workspaceId: workspace?.id ?? null,
      } satisfies SpaceWorkerConnectParams;
      await rpc("spaceWorker.connect", { ...params, projectId });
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
        <SpaceWorkerDirectorySelect
          value={scope}
          workspaces={workspaces}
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

export function SpaceWorkerDirectorySelect({ value, workspaces, onChange, disabled }: {
  value: string;
  workspaces: Workspace[];
  onChange: (value: string) => void;
  disabled: boolean;
}) {
  const id = useId();
  return (
    <>
      <label className="field-label" htmlFor={id}>{t("允许的工作目录")}</label>
      <ChoiceSelect
        id={id}
        value={value}
        options={[
          { value: "", label: t("选择工作目录") },
          { value: "scratch", label: t("为每次任务创建独立临时目录") },
          ...workspaces.map((item) => ({ value: item.id, label: `${item.name} · ${item.path}` })),
        ]}
        onChange={onChange}
        disabled={disabled}
      />
    </>
  );
}

export function useSpaceWorkerConnections() {
  const { connection, onEvent, rpc } = useApp();
  const [shares, setShares] = useState<SpaceWorkerConnection[]>([]);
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
  return shares;
}

export type WorkerResultDraft = {
  read: () => string | undefined;
  write: (value: string) => void;
};

export function WorkerConnection({ share, onOpenSession, onUpdated, resultDraft, runOnly = false, disabled = false }: {
  share: SpaceWorkerConnection;
  onOpenSession: (sessionId: string) => void;
  onUpdated?: () => void | Promise<void>;
  resultDraft?: WorkerResultDraft;
  runOnly?: boolean;
  disabled?: boolean;
}) {
  const { bootstrap, connection, rpc, toast } = useApp();
  const inFlight = useRef(false);
  const [busy, setBusy] = useState(false);
  const [submitted, setSubmitted] = useState<SpaceWorkerRunStatus>();
  const [error, setError] = useState("");
  const [result, setResult] = useState(() => resultDraft?.read() ?? "");
  const resultId = useId();
  const run = share.run;
  const status = run?.status;
  const previousStatus = useRef(status);
  const session = bootstrap?.sessions.find((entry) => entry.id === run?.sessionId);
  const enabled = !disabled && !busy && connection === "online";
  const canSubmitRun = enabled && submitted !== status;

  useEffect(() => {
    const prior = previousStatus.current;
    previousStatus.current = status;
    if (status !== "published" && status !== "failed" && status !== "lease_lost") return;
    resultDraft?.write("");
    if (prior === status) return;
    // The daemon sends results to the Hub after the local confirmation RPC returns.
    void Promise.resolve().then(onUpdated).catch(() => toast(t("请刷新空间后重试。"), "error"));
  }, [onUpdated, resultDraft, status, toast]);

  function updateResult(value: string) {
    setResult(value);
    resultDraft?.write(value);
  }

  async function action(method: string, params: unknown, confirmStatus?: SpaceWorkerRunStatus) {
    if (!enabled || inFlight.current || (confirmStatus !== undefined && !canSubmitRun)) return;
    inFlight.current = true;
    setBusy(true);
    setError("");
    try {
      await rpc(method, params);
      if (confirmStatus !== undefined) setSubmitted(confirmStatus);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "共享操作失败");
      return;
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
    if (confirmStatus !== undefined) {
      await Promise.resolve().then(onUpdated).catch(() => toast(t("请刷新空间后重试。"), "error"));
    }
  }

  function respond(accept: boolean) {
    if (status !== "pending" || !run || (accept && share.status !== "online")) return;
    const params: SpaceWorkerRespondParams = { connectionId: share.id, runId: run.runId, accept };
    void action("spaceWorker.respond", params, status);
  }

  function publish() {
    if (status !== "ready" || !run || !result.trim() || share.status === "paused") return;
    const params: SpaceWorkerPublishParams = { connectionId: share.id, runId: run.runId, result: result.trim() };
    void action("spaceWorker.publish", params, status);
  }

  return (
    <div className="settings-entity-block" aria-busy={busy}>
      {!runOnly ? (
        <>
          <div className="agent-setting-action">
            <strong className="settings-detail-text">{share.source}</strong>
            <SettingsStatus tone={share.status === "online" ? "ok" : share.status === "paused" ? "warn" : "off"}>
              {t(connectionLabels[share.status])}
            </SettingsStatus>
          </div>
          <dl className="settings-data">
            {"projectId" in share && typeof share.projectId === "string" ? (
              <><dt>{t("协作项目")}</dt><dd>{share.projectId}</dd></>
            ) : null}
            <dt>{t("本机执行范围")}</dt>
            <dd>{share.workspacePath ?? t("独立临时目录")}</dd>
            <dt>{t("运行时")}</dt>
            <dd>{runtimeLabel[share.runtime]}</dd>
          </dl>
        </>
      ) : null}
      {run ? (
        <div className={runOnly ? "space-worker-fields" : "settings-entity-block space-worker-fields"}>
          {!runOnly ? <strong className="settings-detail-text">{run.title}</strong> : null}
          <div className="settings-row-meta" role="status">
            {t(runLabels[run.status])}
            {session && run.status === "running" ? ` · ${t(sessionStatusLabel[session.status])}` : ""}
          </div>
          {!runOnly && run.description ? <section><div className="field-label">{t("目标")}</div><div className="settings-detail-text">{run.description}</div></section> : null}
          {!runOnly && run.doneWhen ? <section><div className="field-label">{t("完成标准")}</div><div className="settings-detail-text">{run.doneWhen}</div></section> : null}
          {run.problem ? <div className="settings-row-meta" role="status">{t(run.problem)}</div> : null}
          {run.status === "pending" ? (
            <div className="space-worker-fields">
              {runOnly ? <p className="settings-row-meta">{t("本机执行范围")} · {share.workspacePath ?? t("独立临时目录")}</p> : null}
              <div className="agent-setting-action">
                <button className="primary-button" type="button" disabled={!canSubmitRun || share.status !== "online"} onClick={() => respond(true)}>{t("确认在本机开工")}</button>
                <button className="ghost-button" type="button" disabled={!canSubmitRun} onClick={() => respond(false)}>{t("拒绝任务")}</button>
              </div>
            </div>
          ) : null}
          {session ? (
            <div><button className="ghost-button" type="button" disabled={disabled || busy} onClick={() => onOpenSession(session.id)}>{t("打开本机会话")}</button></div>
          ) : null}
          {run.status === "ready" ? (
            <div className="space-worker-fields">
              <label className="field-label" htmlFor={resultId}>{t("回传给此空间的结果")}</label>
              <textarea
                className="textarea"
                id={resultId}
                value={result}
                maxLength={4000}
                disabled={disabled || busy || submitted === status}
                onChange={(event) => updateResult(event.target.value)}
              />
              <div className="agent-setting-action">
                {run.summary ? <button className="ghost-button" type="button" disabled={!canSubmitRun} onClick={() => updateResult(run.summary ?? "")}>{t("使用会话摘要")}</button> : null}
                <button className="primary-button" type="button" disabled={!canSubmitRun || !result.trim() || share.status === "paused"} onClick={publish}>{t("确认回传结果")}</button>
              </div>
            </div>
          ) : null}
        </div>
      ) : null}
      {error ? <div className="todo-inline-error" role="alert">{t(error)}</div> : null}
      {!runOnly && share.status === "paused" ? (
        <button className="ghost-button" disabled={!enabled} onClick={() => void action("spaceWorker.resume", { connectionId: share.id })}>{t("重试连接")}</button>
      ) : null}
      {!runOnly && share.status !== "disconnected" && share.status !== "revoked" ? (
        <button className="ghost-button" disabled={!enabled} onClick={() => {
          if (window.confirm(t("停止共享会结束当前空间任务的本机运行。确定停止共享？"))) {
            void action("spaceWorker.disconnect", { connectionId: share.id });
          }
        }}>{t("停止共享")}</button>
      ) : null}
    </div>
  );
}
