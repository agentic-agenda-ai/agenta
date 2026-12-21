import { useEffect, useRef, useState } from "react";
import type {
  BackgroundRunStatus,
  BackgroundTrigger,
  RetryBackgroundRunParams,
  Session,
  SetTodoBackgroundPausedParams,
  TodoBackground,
  TodoBackgroundParams,
} from "../protocol";
import { useApp } from "../state";
import { dateTime } from "../lib/format";
import { t } from "../lib/i18n";
import { routineErrorText } from "./routineText";
import { SettingsStatus } from "./SettingsPage";
import "./TodoBackgroundRuns.css";

const sourceLabels: Record<BackgroundTrigger, string> = {
  routine: "例行任务",
  followup: "定时跟进",
  agent_followup: "Agent 安排的跟进",
  delegation: "成员交付跟进",
  question: "问题答复",
  approval: "审批结果",
  pull_request: "PR 状态更新",
  weekly: "周回顾",
  lark: "飞书",
  github: "GitHub",
  other: "自动启动",
};

const statusLabels: Record<BackgroundRunStatus, string> = {
  queued: "已排队",
  delivered: "已交付",
  failed: "执行失败",
  unconfirmed: "交付未确认",
  skipped: "已跳过",
  cancelled: "已取消",
};

export function TodoBackgroundRuns({ todoId, sessions, onOpenSession }: {
  todoId: string;
  sessions: Session[];
  onOpenSession: (session: Session, focusId: string) => void;
}) {
  const { connection, onEvent, rpc } = useApp();
  const online = connection === "online";
  const [background, setBackground] = useState<TodoBackground>();
  const [loadError, setLoadError] = useState<string>();
  const [mutationError, setMutationError] = useState<string>();
  const [reload, setReload] = useState(0);
  const [busy, setBusy] = useState(false);
  const changing = useRef(false);

  useEffect(() => {
    if (!online) return;
    let request = 0;
    let disposed = false;
    async function refresh() {
      const current = ++request;
      try {
        const params: TodoBackgroundParams = { todoId };
        const snapshot = await rpc<TodoBackground>("background.inspect", params);
        if (disposed || current !== request) return;
        setBackground(snapshot);
        setLoadError(undefined);
      } catch (error) {
        if (disposed || current !== request) return;
        setLoadError(routineErrorText(error instanceof Error ? error.message : String(error)));
      }
    }
    const unsubscribe = onEvent((event) => {
      if ((event.type === "backgroundChanged" && event.todoId === todoId) ||
          (event.type === "todoUpserted" && event.todo.id === todoId) ||
          (event.type === "routineUpserted" && (event.routine.todoId === todoId || event.routine.lastTodoId === todoId)) ||
          event.type === "routineRemoved" ||
          (event.type === "sessionUpserted" && event.session.todoId === todoId)) {
        void refresh();
      }
    });
    void refresh();
    return () => {
      disposed = true;
      unsubscribe();
    };
  }, [online, onEvent, reload, rpc, todoId]);

  async function change(key?: string) {
    if (!online || !background || loadError || changing.current) return;
    changing.current = true;
    setBusy(true);
    setMutationError(undefined);
    try {
      if (key === undefined) {
        const params: SetTodoBackgroundPausedParams = { todoId, paused: !background.paused };
        await rpc("background.setPaused", params);
      } else {
        const params: RetryBackgroundRunParams = { todoId, key };
        await rpc("background.retry", params);
      }
    } catch (error) {
      setMutationError(routineErrorText(error instanceof Error ? error.message : String(error)));
    } finally {
      setReload((value) => value + 1);
      setBusy(false);
      changing.current = false;
    }
  }

  return (
    <section className="todo-background-runs" aria-label={t("后台运行")} aria-busy={busy}>
      <div className="settings-section-heading">
        <h2 className="settings-section-title">{t("后台运行")}</h2>
        <div className="settings-actions">
          <button type="button" className="ghost-button" disabled={!online || !background || Boolean(loadError) || busy}
            onClick={() => void change()}>
            {t(background?.paused ? "继续后台运行" : "暂停后台运行")}
          </button>
          <button type="button" className="ghost-button" disabled={!online || busy}
            onClick={() => setReload((value) => value + 1)}>
            {t("刷新")}
          </button>
        </div>
      </div>
      {background?.paused ? <p className="settings-row-meta" role="status">
        {t("后台已暂停，待执行记录会保留。手动对话仍可使用。")}
      </p> : null}
      {!online ? <p className="settings-row-meta">{t("连接恢复后可用")}</p> : null}
      {loadError ? <p className="todo-inline-error" role="alert">{loadError}</p> : null}
      {mutationError ? <p className="todo-inline-error" role="alert">{mutationError}</p> : null}
      {background ? (
        <div className="settings-panel">
          {background.runs.length === 0 ? <p className="settings-empty">{t("还没有后台执行记录。")}</p> :
            background.runs.map((run) => {
              const originId = `background-source-${run.key}`;
              const session = sessions.find((item) => item.id === run.sessionId);
              const times = [
                run.queuedAt && t("入队 · {0}", dateTime(run.queuedAt)),
                run.dispatchedAt && t("交接 · {0}", dateTime(run.dispatchedAt)),
                run.finishedAt && t("记录结果 · {0}", dateTime(run.finishedAt)),
              ].filter(Boolean);
              return (
                <div key={run.key} className="todo-background-row">
                  <div className="routine-row-copy">
                    <div className="settings-row-info">
                      <strong>{t(sourceLabels[run.source])}{run.retryOf ? ` · ${t("人工重试")}` : ""}</strong>
                      <SettingsStatus tone={run.status === "failed" || run.status === "unconfirmed" ? "warn"
                        : run.status === "delivered" ? "ok" : "off"}>{t(statusLabels[run.status])}</SettingsStatus>
                    </div>
                    <div className="settings-row-meta">{times.join(" / ") || t("未记录时间")}</div>
                    {run.reason ? <div className="settings-row-meta">{routineErrorText(run.reason)}</div> : null}
                    {run.status === "unconfirmed" ?
                      <div className="settings-row-meta">{t("请核对原会话确认交付结果。")}</div> : null}
                    {run.sessionId && !session ?
                      <div className="settings-row-meta" data-tooltip={run.sessionId}>{t("原会话不可用")}</div> : null}
                  </div>
                  <div className="settings-actions">
                    {session ? <button type="button" className="ghost-button" id={originId} onClick={() => onOpenSession(session, originId)}
                      data-tooltip={session.title} data-tooltip-overflow="">{t("打开原会话")}</button> : null}
                    {run.canRetry ? <button type="button" className="ghost-button" disabled={!online || Boolean(loadError) || busy}
                      onClick={() => void change(run.key)}>{t("重试")}</button> : null}
                  </div>
                </div>
              );
            })}
        </div>
      ) : null}
    </section>
  );
}
