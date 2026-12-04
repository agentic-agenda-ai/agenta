import { createContext, useContext, useCallback, useEffect, useEffectEvent, useState, type ReactNode } from "react";
import { workspaceArtifactReferences } from "../lib/conversation-artifacts";
import { t } from "../lib/i18n";
import type {
  ConversationArtifact, ConversationArtifactPreview, ListSessionArtifactsParams, ReadSessionArtifactParams, Session,
} from "../protocol";
import { useApp } from "../state";
import { Markdown } from "./Markdown";
import { visibleConversationEvents } from "./useConversationActions";
import "./conversation-artifacts.css";

export function artifactKey({ source, path }: ConversationArtifact) {
  return `${source}:${path}`;
}

type ArtifactIndex = {
  sessionId: string;
  artifacts?: ConversationArtifact[];
  failed?: boolean;
};

function useConversationArtifacts(session: Session | undefined, open: boolean) {
  const { connection, eventsBySession, rpc } = useApp();
  const [index, setIndex] = useState<ArtifactIndex>();
  const sessionId = session?.id;
  const runtime = session?.runtime;
  const worktree = session?.worktreePath;
  const nativeId = session?.nativeSessionId;
  const available = Boolean(worktree || (runtime === "antigravity" && nativeId));
  const events = sessionId ? eventsBySession[sessionId] : undefined;
  const readWorkspaceFiles = useEffectEvent(() => workspaceArtifactReferences(visibleConversationEvents(events) ?? []));

  // Ignore streamed chunks. A completed message or tool provides a stable file reference.
  let revision = 0;
  for (let i = (events?.length ?? 0) - 1; events && i >= 0; i -= 1) {
    const event = events[i];
    if (event.kind === "assistant_message" || event.kind === "file_change" || event.kind === "turn_completed" ||
        (event.kind === "tool_completed" && runtime === "antigravity") ||
        (event.kind === "notice" && (event.data as { historyRewind?: unknown } | null)?.historyRewind)) {
      revision = event.seq;
      break;
    }
  }

  useEffect(() => {
    if (!open || !sessionId || !available || connection !== "online") return;
    let active = true;
    const timer = window.setTimeout(() => {
      const params: ListSessionArtifactsParams = {
        sessionId,
        workspaceFiles: worktree ? readWorkspaceFiles() : [],
      };
      void rpc<ConversationArtifact[]>("session.artifacts", params).then((result) => {
        if (active) setIndex({ sessionId, artifacts: result });
      }).catch(() => {
        if (active) setIndex((current) => ({
          sessionId, artifacts: current?.sessionId === sessionId ? current.artifacts : undefined, failed: true,
        }));
      });
    }, 150);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [available, connection, nativeId, open, revision, rpc, sessionId, worktree]);

  const current = index?.sessionId === sessionId ? index : undefined;
  const status = current?.failed ? "无法读取产物列表" : current?.artifacts || !available ? "这段对话还没有产物。"
    : connection === "online" ? "正在读取文件…" : "当前不可用";
  return { artifacts: available ? current?.artifacts ?? [] : [], status: t(status) };
}

type ConversationWorkspace = {
  artifacts: ConversationArtifact[];
  status: string;
  activeArtifact?: string;
  onOverviewToggle: (open: boolean) => void;
  openArtifact: (artifact: ConversationArtifact) => void;
  showExecution: boolean;
  showMessages: () => void;
  toggleExecution: () => void;
};

const ConversationWorkspaceContext = createContext<ConversationWorkspace | null>(null);

export function useConversationWorkspace() {
  const workspace = useContext(ConversationWorkspaceContext);
  if (!workspace) throw new Error("Conversation needs a workspace");
  return workspace;
}

type ArtifactReaderState = {
  sessionId: string;
  tabs: ConversationArtifact[];
  active?: string;
};

export function ConversationArtifactWorkspace({ session, heading, children }: {
  session?: Session;
  heading: ReactNode;
  children: ReactNode;
}) {
  const sessionId = session?.id;
  const [overviewSession, setOverviewSession] = useState<string>();
  const [reader, setReader] = useState<ArtifactReaderState>();
  const [executionSession, setExecutionSession] = useState<string>();
  const current = reader?.sessionId === sessionId ? reader : undefined;
  const activeArtifact = current?.active;
  const { artifacts, status } = useConversationArtifacts(session, Boolean(activeArtifact || (sessionId && overviewSession === sessionId)));

  function openArtifact(artifact: ConversationArtifact) {
    if (!sessionId) return;
    const active = artifactKey(artifact);
    setReader((previous) => {
      const tabs = previous?.sessionId === sessionId ? previous.tabs : [];
      return {
        sessionId, active,
        tabs: tabs.some((item) => artifactKey(item) === active) ? tabs : [...tabs, artifact],
      };
    });
  }

  function updateReader(update: (state: ArtifactReaderState) => ArtifactReaderState | undefined) {
    setReader((previous) => previous && previous.sessionId === sessionId ? update(previous) : previous);
  }

  const showMessages = useCallback(() => {
    setReader((previous) => previous && previous.sessionId === sessionId && previous.active
      ? { ...previous, active: undefined } : previous);
  }, [sessionId]);

  function closeTab(key: string) {
    updateReader((state) => {
      const index = state.tabs.findIndex((item) => artifactKey(item) === key);
      if (index < 0) return state;
      const tabs = state.tabs.filter((item) => artifactKey(item) !== key);
      if (!tabs.length) return undefined;
      const active = state.active === key ? artifactKey(tabs[Math.min(index, tabs.length - 1)]) : state.active;
      return { ...state, tabs, active };
    });
  }

  return (
    <div className="detail-pane conversation-workspace" data-reading={activeArtifact ? "" : undefined}>
      <ConversationWorkspaceContext.Provider value={{
        artifacts, status, openArtifact, activeArtifact, showMessages,
        onOverviewToggle: (open) => setOverviewSession((previous) =>
          open ? sessionId : previous === sessionId ? undefined : previous),
        showExecution: Boolean(sessionId && executionSession === sessionId),
        toggleExecution: () => {
          setExecutionSession((previous) => previous === sessionId ? undefined : sessionId);
          updateReader((state) => state.active ? { ...state, active: undefined } : state);
        },
      }}>
        <div className="conversation-workspace-heading">{heading}</div>
        {current ? (
          <div className="conversation-workspace-tabs">
            <button type="button" className="ghost-button conversation-message-tab" aria-pressed={!activeArtifact}
              title={t("返回对话")} onClick={showMessages}>
              {t("对话消息")}
            </button>
            <div className="conversation-reader-tabs" role="group" aria-label={t("已打开的产物")}>
              {current.tabs.map((artifact) => {
                const key = artifactKey(artifact);
                return (
                  <div className="conversation-reader-tab" key={key} data-active={key === activeArtifact ? "" : undefined}>
                    <button type="button" title={artifact.title} aria-pressed={key === activeArtifact}
                      onClick={() => updateReader((state) => ({ ...state, active: key }))}>{artifact.title}</button>
                    <button type="button" aria-label={t("关闭产物 {0}", artifact.title)} onClick={() => closeTab(key)}>×</button>
                  </div>
                );
              })}
            </div>
          </div>
        ) : null}
        {children}
      </ConversationWorkspaceContext.Provider>
      {current && sessionId ? (
        <section className="conversation-artifact-reader" hidden={!activeArtifact} aria-label={t("产物预览")}>
          {current.tabs.map((stored) => {
            const key = artifactKey(stored);
            const artifact = artifacts.find((item) => artifactKey(item) === key) ?? stored;
            return (
              <div key={key} className="conversation-reader-page" hidden={key !== activeArtifact}>
                <ArtifactPreview key={artifact.updatedAt} artifact={artifact} sessionId={sessionId} />
              </div>
            );
          })}
        </section>
      ) : null}
    </div>
  );
}

function ArtifactPreview({ artifact, sessionId }: { artifact: ConversationArtifact; sessionId: string }) {
  const { rpc, toast, connection } = useApp();
  const [preview, setPreview] = useState<ConversationArtifactPreview>();
  const [error, setError] = useState(false);
  const [retry, setRetry] = useState(0);
  const { format, path, source } = artifact;
  const bridge = window.agenta;
  const canOpen = source === "workspace" && bridge?.openSessionFile;

  useEffect(() => {
    if (format === "file" || connection !== "online" || preview) return;
    let active = true;
    setError(false);
    const params: ReadSessionArtifactParams = { sessionId, path, source };
    void rpc<ConversationArtifactPreview>("session.artifactPreview", params).then((result) => {
      if (active) setPreview(result);
    }).catch(() => { if (active) setError(true); });
    return () => { active = false; };
  }, [connection, format, path, preview, retry, rpc, sessionId, source]);

  return (
    <article className="conversation-artifact-preview" aria-label={artifact.title}>
      <header>
        <small>{path}</small>
        {canOpen ? <button type="button" className={format === "file" ? "primary-button" : "ghost-button"}
          onClick={() => void bridge.openSessionFile(sessionId, path).catch(() => toast(t("文件不可用"), "error"))}>
          {t("打开原文件")}
        </button> : null}
      </header>
      {format === "file" ? (canOpen ? null : <p>{t("请在 Agenta 桌面端打开此文件。")}</p>) : (
        <div className="conversation-artifact-content" aria-busy={!preview && !error && connection === "online"}>
          {preview ? (
            <>
              {format === "markdown" ? <Markdown text={preview.content} /> : <pre>{preview.content}</pre>}
              {preview.truncated ? <p role="status">{t("预览仅显示文件开头。")}</p> : null}
            </>
          ) : <>
            <p role="status">{t(connection !== "online" ? "连接恢复后可用" : error ? "无法预览产物" : "正在读取文件…")}</p>
            {error && connection === "online" ? (
              <button type="button" className="ghost-button" onClick={() => setRetry((value) => value + 1)}>{t("重试")}</button>
            ) : null}
          </>}
        </div>
      )}
    </article>
  );
}
