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
import { useAddWorkspace } from "../lib/useAddWorkspace";
import { useApp } from "../state";
import { AddDirectoryIcon, UnsetIcon, WorkspaceBadge } from "./choiceIcons";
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

export function workerHasCredential(share: SpaceWorkerConnection) {
  return share.status !== "disconnected" && share.status !== "revoked";
}

export const temporaryWorkerDirectory = "scratch";

export function SpaceWorkerSettings({ agent, onOpenSession }: {
  agent: Agent;
  onOpenSession: (sessionId: string) => void;
}) {
  const { bootstrap, connection, rpc, toast } = useApp();
  const { shares, status, refresh } = useSpaceWorkerConnections();
  const [invite, setInvite] = useState("");
  const [scope, setScope] = useState(temporaryWorkerDirectory);
  const inFlight = useRef(false);
  const [submitting, setSubmitting] = useState(false);
  const [failed, setFailed] = useState(false);
  const workspaces = bootstrap?.workspaces ?? [];
  const local = agent.permissions.allowedMachines.includes("local");
  const workspace = workspaces.find((item) => item.id === scope);
  let source = "";
  let projectId: string | undefined;
  try {
    const input = invite.trim();
    const url = new URL(input);
    const loopback = url.hostname === "localhost" || url.hostname === "[::1]" || /^127(?:\.\d{1,3}){3}$/.test(url.hostname);
    if (/^https?:\/\//i.test(input) && !/[\r\n\t\\]/.test(input)
      && (url.protocol === "https:" || (url.protocol === "http:" && loopback))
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
    if (!local || !source || inFlight.current || connection !== "online" || (!workspace && scope !== temporaryWorkerDirectory)) return;
    inFlight.current = true;
    setSubmitting(true);
    setFailed(false);
    try {
      const params = {
        inviteUrl: invite.trim(),
        agentId: agent.id,
        workspaceId: workspace?.id ?? null,
      } satisfies SpaceWorkerConnectParams;
      await rpc("spaceWorker.connect", { ...params, projectId });
      setInvite("");
      setScope(temporaryWorkerDirectory);
      refresh();
      toast(t("已接入。确认开工后，任务将在「{0}」中执行。", workspace?.path ?? t("独立临时目录")), "success");
    } catch {
      setFailed(true);
    } finally {
      inFlight.current = false;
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
          onChange={(event) => { setInvite(event.target.value); setFailed(false); }}
          autoComplete="off"
          spellCheck={false}
          maxLength={2048}
          disabled={!local || submitting}
        />
        {source ? (
          <div className="settings-detail-text">
            {source}
            {projectId ? <p className="settings-row-meta">{t("此邀请只授权项目 {0}。", projectId)}</p> : null}
          </div>
        ) : invite.trim() ? <p className="settings-row-meta">{t("请输入完整的 Agent 邀请链接。")}</p> : null}
        <SpaceWorkerDirectorySelect
          value={scope}
          workspaces={workspaces}
          onChange={(value) => { setScope(value); setFailed(false); }}
          disabled={!local || submitting}
        />
        {!local ? <div className="settings-row-meta">{t("此 Agent 未授权在本机运行。")}</div> : null}
        {failed ? <div className="todo-inline-error" role="alert">{t("接入协作空间失败")}</div> : null}
        <div>
          <button className="primary-button" type="submit" disabled={!local || submitting || connection !== "online" || !source || (!workspace && scope !== temporaryWorkerDirectory)}>
            {t(submitting ? "接入中…" : "接入协作空间")}
          </button>
        </div>
      </form>
      {status === "loading" ? <p role="status">{t("正在加载…")}</p> : null}
      {status === "error" ? <button type="button" className="ghost-button" onClick={refresh}>{t("加载失败，重试")}</button> : null}
      {shares.filter((share) => share.agentId === agent.id).map((share) => (
        <WorkerConnection key={`${share.id}/${share.run?.runId ?? ""}`} share={share}
          disabled={status !== "ready"} onOpenSession={onOpenSession} />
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
  const { canAddDirectory, addingDirectory, addWorkspace, mergeWorkspaces } = useAddWorkspace();
  const directoryOptions = mergeWorkspaces(workspaces);
  return (
    <>
      <label className="field-label" htmlFor={id}>{t("允许的工作目录")}</label>
      <ChoiceSelect
        id={id}
        value={value}
        actions={canAddDirectory ? [{
          id: "add-directory",
          label: t("添加执行目录…"),
          icon: <AddDirectoryIcon />,
          disabled: disabled || addingDirectory,
          onSelect: () => void addWorkspace((workspace) => onChange(workspace.id)),
        }] : undefined}
        options={[
          { value: "", label: t("选择工作目录"), icon: <UnsetIcon /> },
          { value: temporaryWorkerDirectory, label: t("为每次任务创建独立临时目录"), icon: <UnsetIcon /> },
          ...directoryOptions.map((item) => ({
            value: item.id,
            label: item.name,
            detail: item.path,
            icon: <WorkspaceBadge name={item.name} />,
          })),
        ]}
        onChange={onChange}
        disabled={disabled || addingDirectory}
      />
    </>
  );
}

export function useSpaceWorkerConnections(enabled = true) {
  const { connection, onEvent, rpc } = useApp();
  const [shares, setShares] = useState<SpaceWorkerConnection[]>([]);
  const [status, setStatus] = useState<"loading" | "ready" | "error">("loading");
  const refreshRef = useRef<() => void>(() => {});
  useEffect(() => {
    if (!enabled || connection !== "online") {
      setStatus("loading");
      return;
    }
    let active = true;
    let refreshing = false;
    let pending = false;
    const refresh = async () => {
      if (!active) return;
      if (refreshing) {
        pending = true;
        return;
      }
      refreshing = true;
      do {
        pending = false;
        try {
          const next = await rpc<SpaceWorkerConnection[]>("spaceWorker.list");
          if (active && !pending) {
            setShares(next);
            setStatus("ready");
          }
        } catch {
          if (active && !pending) setStatus("error");
        }
      } while (active && pending);
      refreshing = false;
    };
    refreshRef.current = refresh;
    const unsubscribe = onEvent((event) => {
      if (event.type === "spaceWorkerChanged") void refresh();
    });
    void refresh();
    window.addEventListener("focus", refresh);
    return () => {
      active = false;
      window.removeEventListener("focus", refresh);
      unsubscribe();
    };
  }, [connection, enabled, onEvent, rpc]);
  return { shares, status: connection === "online" ? status : "loading", refresh: () => refreshRef.current() };
}

export type WorkerResultDraft = {
  read: () => string | undefined;
  write: (value: string) => void;
};

// Both the Todo and Agent settings can edit the same local result.
const resultDrafts = new Map<string, { text: string; mirror?: WorkerResultDraft }>();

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
  const run = share.run;
  const draftKey = JSON.stringify([share.id, run?.runId]);
  const [result, setResult] = useState(() => resultDrafts.get(draftKey)?.text ?? resultDraft?.read() ?? "");
  const resultId = useId();
  const status = run?.status;
  const previousStatus = useRef(status);
  const session = bootstrap?.sessions.find((entry) => entry.id === run?.sessionId);
  const enabled = !disabled && !busy && connection === "online";
  const credential = workerHasCredential(share);
  const canSubmitRun = enabled && credential && submitted !== status;

  useEffect(() => {
    const prior = previousStatus.current;
    previousStatus.current = status;
    if (status === "published") {
      (resultDraft ?? resultDrafts.get(draftKey)?.mirror)?.write("");
      resultDrafts.delete(draftKey);
      setResult("");
    }
    if (prior === status) return;
    setSubmitted(undefined);
    if (status !== "published" && status !== "failed" && status !== "lease_lost") return;
    // The daemon sends results to the Hub after the local confirmation RPC returns.
    void Promise.resolve().then(onUpdated).catch(() => toast(t("请刷新空间后重试。"), "error"));
  }, [draftKey, onUpdated, resultDraft, status, toast]);

  function updateResult(value: string) {
    setResult(value);
    const mirror = resultDraft ?? resultDrafts.get(draftKey)?.mirror;
    if (value) resultDrafts.set(draftKey, { text: value, mirror });
    else resultDrafts.delete(draftKey);
    mirror?.write(value);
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
            {t(!credential ? connectionLabels[share.status] :
              submitted === status ? "已确认，正在同步任务状态…" : runLabels[run.status])}
            {session && run.status === "running" ? ` · ${t(sessionStatusLabel[session.status])}` : ""}
          </div>
          {!runOnly && run.description ? <section><div className="field-label">{t("目标")}</div><div className="settings-detail-text">{run.description}</div></section> : null}
          {!runOnly && run.doneWhen ? <section><div className="field-label">{t("完成标准")}</div><div className="settings-detail-text">{run.doneWhen}</div></section> : null}
          {run.problem ? <div className="settings-row-meta" role="status">{t(run.problem)}</div> : null}
          {credential && run.status === "pending" ? (
            <div className="space-worker-fields">
              {runOnly ? <p className="settings-row-meta">{t("本机执行范围")} · {share.workspacePath ?? t("独立临时目录")}</p> : null}
              <div className="agent-setting-action">
                <button className="primary-button" type="button" disabled={!canSubmitRun || share.status !== "online"} onClick={() => respond(true)}>{t("确认在本机开工")}</button>
                <button className="ghost-button" type="button" disabled={!canSubmitRun} onClick={() => respond(false)}>{t("拒绝任务")}</button>
              </div>
            </div>
          ) : null}
          {session ? (
            <div><button className="ghost-button" type="button" disabled={busy || connection !== "online"} onClick={() => onOpenSession(session.id)}>{t("打开本机会话")}</button></div>
          ) : null}
          {credential && run.status === "ready" ? (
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
                {run.summary ? <button className="ghost-button" type="button" disabled={!canSubmitRun || run.summary === result} onClick={() => {
                  if (!result.trim() || window.confirm(t("用会话摘要替换当前回传草稿？"))) {
                    updateResult(Array.from(run.summary ?? "").slice(0, 4000).join(""));
                  }
                }}>{t("使用会话摘要")}</button> : null}
                <button className="primary-button" type="button" disabled={!canSubmitRun || !result.trim() || share.status === "paused"} onClick={publish}>{t("确认回传结果")}</button>
              </div>
            </div>
          ) : null}
          {result && (!credential || run.status === "lease_lost") ? (
            <div>
              <label className="field-label" htmlFor={resultId}>{t("未回传的本机草稿")}</label>
              <textarea className="textarea" id={resultId} value={result} readOnly />
            </div>
          ) : null}
        </div>
      ) : null}
      {error ? <div className="todo-inline-error" role="alert">{t(error)}</div> : null}
      {!runOnly && share.status === "paused" ? (
        <button className="ghost-button" disabled={!enabled} onClick={() => void action("spaceWorker.resume", { connectionId: share.id })}>{t("重试连接")}</button>
      ) : null}
      {!runOnly && credential ? (
        <button className="ghost-button" disabled={!enabled} onClick={() => {
          if (window.confirm(t("停止共享会结束当前空间任务的本机运行。确定停止共享？"))) {
            void action("spaceWorker.disconnect", { connectionId: share.id });
          }
        }}>{t("停止共享")}</button>
      ) : null}
    </div>
  );
}
