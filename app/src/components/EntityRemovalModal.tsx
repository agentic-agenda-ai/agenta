import { useEffect, useMemo, useState } from "react";
import {
  ArchiveIcon,
  CircleAlertIcon,
  Trash2Icon,
} from "lucide-react";
import { sessionStatusLabel } from "../lib/format";
import { t } from "../lib/i18n";
import type { Agent, Bootstrap, Group, RemovalImpact, Session } from "../protocol";
import { useApp } from "../state";
import { AgentBadge } from "./choiceIcons";
import { ChoiceSelect } from "./ChoiceControls";
import { Modal } from "./ui";

export type RemovalTarget =
  | { kind: "agent"; agent: Agent }
  | { kind: "group"; group: Group };
export type RemovalIntent = "archive" | "delete";

type RemovalResult = { action: "archived" | "deleted"; id: string };

const emptyImpact: RemovalImpact = {
  runningSessions: [],
  idleSessions: [],
  activeTodos: [],
  leadingGroups: [],
  memberGroups: [],
  linkedProjects: [],
  linkedWorkspaces: [],
  linkedRoutinesCount: 0,
  linkedBotsCount: 0,
  memoriesCount: 0,
  hasBot: false,
  hasSpaceWorker: false,
  activeWorker: false,
  isDefaultGroup: false,
  isDefaultAgent: false,
  isRouterAgent: false,
};

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

export function EntityRemovalModal({
  target,
  intent,
  onClose,
  onOpenSession,
  onCompleted,
}: {
  target: RemovalTarget;
  intent: RemovalIntent;
  onClose: () => void;
  onOpenSession?: (session: Session) => void;
  onCompleted?: (result: RemovalResult) => void;
}) {
  const { bootstrap, rpc, refresh, toast } = useApp();
  const targetId = target.kind === "agent" ? target.agent.id : target.group.id;
  const targetName = target.kind === "agent" ? target.agent.name : target.group.name;
  const archived = target.kind === "agent" ? target.agent.archived : target.group.archived;
  const [impact, setImpact] = useState<RemovalImpact | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [retry, setRetry] = useState(0);
  const [archiveIdle, setArchiveIdle] = useState(false);
  const [replacements, setReplacements] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<"archive" | "delete" | null>(null);

  useEffect(() => {
    let active = true;
    setImpact(null);
    setLoading(true);
    setError(null);
    setReplacements({});
    const method = target.kind === "agent" ? "agent.inspectRemoval" : "group.inspectRemoval";
    const params = target.kind === "agent" ? { agentId: targetId } : { groupId: targetId };
    void rpc<RemovalImpact>(method, params, { quiet: true }).then((result) => {
      if (!active) return;
      setImpact({ ...emptyImpact, ...result });
      setArchiveIdle(intent === "delete" && result.idleSessions.length > 0);
    }).catch((cause) => {
      if (active) setError(errorMessage(cause));
    }).finally(() => {
      if (active) setLoading(false);
    });
    return () => { active = false; };
  }, [intent, rpc, target.kind, targetId, retry]);

  const value = impact ?? emptyImpact;
  const leadingGroups = target.kind === "agent"
    ? value.leadingGroups.filter((group) => group.leadAgentId === target.agent.id)
    : [];
  const replacementCandidates = useMemo(() => {
    if (target.kind !== "agent") return [];
    return (bootstrap?.agents ?? []).filter((agent) => !agent.archived && agent.id !== target.agent.id);
  }, [bootstrap?.agents, target]);
  const replacementMap = useMemo(() => {
    const entries = leadingGroups.flatMap((group) => {
      const replacement = replacements[group.id];
      return replacement ? [[group.id, replacement] as const] : [];
    });
    return Object.fromEntries(entries) as Record<string, string>;
  }, [leadingGroups, replacements]);
  const missingForArchive = leadingGroups.some((group) => !group.archived && !replacements[group.id]);
  const missingForDelete = leadingGroups.some((group) => !replacements[group.id]);
  const runningCount = value.runningSessions.length;
  const idleCount = value.idleSessions.length;
  const workerBlocked = value.activeWorker;
  const archiveBlocked = runningCount > 0 || workerBlocked || missingForArchive;
  const deleteBlocked = runningCount > 0 || workerBlocked || missingForDelete || (idleCount > 0 && !archiveIdle);
  const blockedReasons: string[] = [];
  if (runningCount > 0) {
    blockedReasons.push(t("有 {0} 条运行中的会话，请先停止或处理后再继续。", runningCount));
  }
  if (workerBlocked) {
    blockedReasons.push(t("协作空间 Worker 正在执行任务，请先等待任务结束。"));
  }
  if (missingForArchive) {
    blockedReasons.push(t("请先为担任组长的小组选择继任组长。"));
  } else if (missingForDelete) {
    blockedReasons.push(t("永久删除前还需为已归档的组长小组选择继任组长。"));
  }
  if (idleCount > 0 && !archiveIdle) {
    blockedReasons.push(t("永久删除前需先勾选归档这 {0} 条静止会话。", idleCount));
  }

  function sessionTitle(session: Session) {
    return session.title.trim() || t("未命名会话");
  }

  function sessionContext(session: Session) {
    if (target.kind === "group") {
      return bootstrap?.agents.find((agent) => agent.id === session.agentId)?.name
        ?? session.agentNameSnapshot
        ?? t("已删除的 Agent");
    }
    const group = session.groupId
      ? bootstrap?.groups.find((entry) => entry.id === session.groupId)
      : undefined;
    return group?.name ?? session.groupNameSnapshot ?? "";
  }

  function openSession(session: Session) {
    if (busy) return;
    onClose();
    onOpenSession?.(session);
  }

  async function archiveEntity() {
    if (busy || !impact || archiveBlocked) return;
    setBusy("archive");
    try {
      if (target.kind === "agent") {
        await rpc<Bootstrap>("agent.setArchived", {
          agentId: target.agent.id,
          archived: true,
          ...(Object.keys(replacementMap).length ? { replacementLeadByGroup: replacementMap } : {}),
        });
      } else {
        await rpc<Bootstrap>("group.setArchived", {
          groupId: target.group.id,
          archived: true,
        });
      }
      await refresh();
      toast(target.kind === "agent"
        ? t("已归档 Agent「{0}」", targetName)
        : t("已归档小组「{0}」", targetName), "success");
      onCompleted?.({ action: "archived", id: targetId });
      onClose();
    } catch {
      // rpc surfaces the error
    } finally {
      setBusy(null);
    }
  }

  async function deleteEntity() {
    if (busy || !impact || deleteBlocked) return;
    setBusy("delete");
    try {
      const includeIdle = idleCount > 0 && archiveIdle;
      if (target.kind === "agent") {
        await rpc<Bootstrap>("agent.delete", {
          agentId: target.agent.id,
          ...(includeIdle ? { archiveIdleSessions: true } : {}),
          ...(Object.keys(replacementMap).length ? { replacementLeadByGroup: replacementMap } : {}),
        });
      } else {
        await rpc<Bootstrap>("group.delete", {
          groupId: target.group.id,
          ...(includeIdle ? { archiveIdleSessions: true } : {}),
        });
      }
      await refresh();
      toast(target.kind === "agent" ? t("Agent 已删除") : t("小组已删除"), "success");
      onCompleted?.({ action: "deleted", id: targetId });
      onClose();
    } catch {
      // rpc surfaces the error
    } finally {
      setBusy(null);
    }
  }

  const title = target.kind === "agent"
    ? intent === "archive" ? t("归档 Agent「{0}」", targetName) : t("删除 Agent「{0}」", targetName)
    : intent === "archive" ? t("归档小组「{0}」", targetName) : t("删除小组「{0}」", targetName);

  const renderSession = (session: Session, running: boolean) => (
    <button
      key={session.id}
      type="button"
      className="entity-removal-session"
      onClick={() => openSession(session)}
      disabled={busy !== null}
    >
      <span className="entity-removal-session-copy">
        <strong data-tooltip={sessionTitle(session)} data-tooltip-overflow="">{sessionTitle(session)}</strong>
        <span className="settings-row-meta">
          {[t(sessionStatusLabel[session.status]), sessionContext(session)].filter(Boolean).join(" · ")}
        </span>
      </span>
      <span className={`chip ${running ? "orange" : "dim"}`}>{t(sessionStatusLabel[session.status])}</span>
    </button>
  );

  return (
    <Modal
      title={title}
      width={640}
      onClose={() => { if (!busy) onClose(); }}
      footer={(
        <>
          <button type="button" className="ghost-button" disabled={busy !== null} onClick={onClose}>
            {t("取消")}
          </button>
          {!archived ? (
            <button
              type="button"
              className="primary-button entity-removal-archive"
              disabled={loading || !impact || archiveBlocked || busy !== null}
              onClick={() => void archiveEntity()}
            >
              <ArchiveIcon size={14} aria-hidden="true" />
              {t(busy === "archive" ? "归档中…" : "归档（保留所有历史，随时恢复）")}
            </button>
          ) : null}
          <button
            type="button"
            className="ghost-button danger entity-removal-delete"
            disabled={loading || !impact || deleteBlocked || busy !== null}
            onClick={() => void deleteEntity()}
          >
            <Trash2Icon size={14} aria-hidden="true" />
            {t(busy === "delete" ? "删除中…" : "永久删除")}
          </button>
        </>
      )}
    >
      {loading ? (
        <div className="entity-removal-loading" role="status">{t("正在读取影响范围…")}</div>
      ) : null}
      {error ? (
        <div className="entity-removal-loading" role="alert">
          <span>{t("无法读取影响范围：{0}", error)}</span>
          <button type="button" className="ghost-button" onClick={() => setRetry((current) => current + 1)}>
            {t("重试")}
          </button>
        </div>
      ) : null}
      {impact ? (
        <>
          {!archived ? (
            <div className="entity-removal-recommend">
              <div className="entity-removal-recommend-title">
                <ArchiveIcon size={15} aria-hidden="true" />
                <span>{t("归档（保留所有历史，随时恢复）")}</span>
              </div>
              <p className="settings-row-meta">
                {t("归档后将从新建 Todo、会话和派工选择器中隐藏，并清除默认 Agent/小组及路由配置；历史会话、活跃 Todo 关联和作用域记忆保留，随时可以恢复。")}
              </p>
            </div>
          ) : null}

          {value.isDefaultGroup || value.isDefaultAgent || value.isRouterAgent ? (
            <div className="entity-removal-warnings">
              {value.isDefaultGroup ? (
                <p className="entity-removal-warning" role="note">
                  <CircleAlertIcon size={14} aria-hidden="true" />
                  <span>{t("全局默认小组：归档或删除后会清空默认小组设置。")}</span>
                </p>
              ) : null}
              {value.isDefaultAgent ? (
                <p className="entity-removal-warning" role="note">
                  <CircleAlertIcon size={14} aria-hidden="true" />
                  <span>{t("全局默认 Agent：归档或删除后会清空默认 Agent 设置。")}</span>
                </p>
              ) : null}
              {value.isRouterAgent ? (
                <p className="entity-removal-warning" role="note">
                  <CircleAlertIcon size={14} aria-hidden="true" />
                  <span>{t("路由 Agent：归档或删除后会清空路由 Agent 设置。")}</span>
                </p>
              ) : null}
            </div>
          ) : null}

          {leadingGroups.length > 0 ? (
            <section className="entity-removal-block" aria-labelledby="entity-removal-lead-title">
              <h3 id="entity-removal-lead-title">{t("继任组长")}</h3>
              <p className="settings-row-meta">
                {t("这个 Agent 正在担任以下小组的组长，请先为每个小组选择继任组长。已归档小组仅永久删除时需要继任。")}
              </p>
              {leadingGroups.map((group) => (
                <div className="entity-removal-replacement-row" key={group.id}>
                  <span className="entity-removal-replacement-group">
                    <span aria-hidden="true">{group.emoji}</span>
                    <strong>{group.name}</strong>
                    {group.archived ? <span className="chip dim">{t("已归档")}</span> : null}
                  </span>
                  <ChoiceSelect
                    aria-label={t("选择「{0}」的继任组长", group.name)}
                    value={replacements[group.id] ?? ""}
                    disabled={busy !== null || replacementCandidates.length === 0}
                    options={[
                      { value: "", label: t("选择继任组长") },
                      ...replacementCandidates.map((agent) => ({
                        value: agent.id,
                        label: agent.name,
                        detail: [agent.title, agent.model].filter(Boolean).join(" · "),
                        icon: <AgentBadge name={agent.name} color={agent.color} />,
                      })),
                    ]}
                    onChange={(agentId) => setReplacements((current) => ({ ...current, [group.id]: agentId }))}
                  />
                </div>
              ))}
              {replacementCandidates.length === 0 ? (
                <p className="settings-row-meta">{t("没有可接任的其他 Agent，请先创建另一个 Agent，或先到小组中调整组长。")}</p>
              ) : null}
            </section>
          ) : null}

          <section className="entity-removal-block" aria-label={t("影响范围")}>
            <h3>{t("影响范围")}</h3>
            <dl className="settings-data entity-removal-data">
              <dt>{t("活跃 Todo")}</dt>
              <dd>{t("{0} 个 · 删除后解绑，归档保留", value.activeTodos.length)}</dd>
              {target.kind === "group" ? (
                <>
                  <dt>{t("关联项目")}</dt>
                  <dd>{value.linkedProjects.length
                    ? `${value.linkedProjects.length} · ${value.linkedProjects.map((project) => project.name).join("、")}`
                    : t("无")}</dd>
                  <dt>{t("关联工作区")}</dt>
                  <dd>{value.linkedWorkspaces.length
                    ? `${value.linkedWorkspaces.length} · ${value.linkedWorkspaces.map((workspace) => workspace.name).join("、")}`
                    : t("无")}</dd>
                  <dt>{t("定时任务")}</dt>
                  <dd>{t("{0} 个", value.linkedRoutinesCount)}</dd>
                  <dt>{t("关联 Bot")}</dt>
                  <dd>{t("{0} 个", value.linkedBotsCount)}</dd>
                  <dt>{t("记忆")}</dt>
                  <dd>{t("{0} 条", value.memoriesCount)}</dd>
                </>
              ) : (
                <>
                  <dt>{t("担任组长的小组")}</dt>
                  <dd>{value.leadingGroups.length
                    ? `${value.leadingGroups.length} · ${value.leadingGroups.map((group) => group.name).join("、")}`
                    : t("无")}</dd>
                  <dt>{t("所在小组")}</dt>
                  <dd>{value.memberGroups.length
                    ? `${value.memberGroups.length} · ${value.memberGroups.map((group) => group.name).join("、")}`
                    : t("无")}</dd>
                  <dt>{t("关联项目")}</dt>
                  <dd>{value.linkedProjects.length
                    ? `${value.linkedProjects.length} · ${value.linkedProjects.map((project) => project.name).join("、")}`
                    : t("无")}</dd>
                  <dt>{t("定时任务")}</dt>
                  <dd>{t("{0} 个", value.linkedRoutinesCount)}</dd>
                  <dt>{t("飞书 Bot")}</dt>
                  <dd>{t(value.hasBot ? "已绑定（克隆不会复制）" : "未绑定")}</dd>
                  <dt>{t("协作空间 Worker")}</dt>
                  <dd>{t(value.activeWorker
                    ? "正在执行任务（需先等待结束）"
                    : value.hasSpaceWorker ? "已绑定（仅提示，克隆不会复制）" : "未绑定")}</dd>
                  <dt>{t("记忆")}</dt>
                  <dd>{t("{0} 条", value.memoriesCount)}</dd>
                </>
              )}
            </dl>
          </section>

          {runningCount > 0 ? (
            <section className="entity-removal-block" aria-labelledby="entity-removal-running-title">
              <h3 id="entity-removal-running-title">{t("运行中的会话（{0}）", runningCount)}</h3>
              <p className="settings-row-meta">{t("必须先停止或处理这些会话，才能归档或删除。点击会话可跳转。")}</p>
              <div className="entity-removal-sessions">
                {value.runningSessions.map((session) => renderSession(session, true))}
              </div>
            </section>
          ) : null}

          {idleCount > 0 ? (
            <section className="entity-removal-block" aria-labelledby="entity-removal-idle-title">
              <h3 id="entity-removal-idle-title">{t("静止未归档会话（{0}）", idleCount)}</h3>
              <label className="entity-removal-check">
                <input
                  type="checkbox"
                  checked={archiveIdle}
                  disabled={busy !== null}
                  onChange={(event) => setArchiveIdle(event.currentTarget.checked)}
                />
                <span>{t("归档这 {0} 条静止会话并继续", idleCount)}</span>
              </label>
              <p className="settings-row-meta">
                {t("永久删除时勾选会归档这些会话并保留全部聊天记录与证据；点击会话可跳转。")}
              </p>
              <div className="entity-removal-sessions">
                {value.idleSessions.map((session) => renderSession(session, false))}
              </div>
            </section>
          ) : null}

          {blockedReasons.length > 0 ? (
            <p className="entity-removal-blocked" role="status">{blockedReasons.join(" ")}</p>
          ) : null}

          <div className="entity-removal-delete-note">
            <div className="entity-removal-recommend-title entity-removal-danger-title">
              <Trash2Icon size={14} aria-hidden="true" />
              <span>{t("永久删除不可恢复")}</span>
            </div>
            <p className="settings-row-meta">
              {t("永久删除会清理配置、成员关系、默认及路由配置、定时任务、作用域记忆和 Bot 路由；活跃 Todo 会解除关联但不会删除，历史会话会保留并记录原名快照。")}
            </p>
          </div>
        </>
      ) : null}
    </Modal>
  );
}
