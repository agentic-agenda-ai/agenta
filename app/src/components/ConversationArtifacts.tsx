import { createContext, useContext, useCallback, useEffect, useEffectEvent, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { workspaceArtifactReferences } from "../lib/conversation-artifacts";
import { closeConversationTab, conversationTabKey, openConversationTab, type ConversationTab, type ConversationTabsState } from "../lib/conversation-tabs";
import { sessionStatusLabel } from "../lib/format";
import { t } from "../lib/i18n";
import type {
  ConversationArtifact, ConversationArtifactPreview, ListSessionArtifactsParams, ReadSessionArtifactParams,
  ResolveSessionFileParams, Session,
} from "../protocol";
import { useApp } from "../state";
import { Markdown } from "./Markdown";
import { ConversationFilesDialog } from "./ConversationFiles";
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
  const [retry, setRetry] = useState(0);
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
      void rpc<ConversationArtifact[]>("session.artifacts", params, { quiet: true }).then((result) => {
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
  }, [available, connection, nativeId, open, revision, rpc, sessionId, retry, worktree]);

  const current = index?.sessionId === sessionId ? index : undefined;
  const status = current?.failed ? "无法读取产物列表" : current?.artifacts || !available ? "这段对话还没有产物。"
    : connection === "online" ? "正在读取文件…" : "当前不可用";
  return {
    artifacts: available ? current?.artifacts ?? [] : [], status: t(status),
    retry: current?.failed && connection === "online" ? () => setRetry((value) => value + 1) : undefined,
  };
}

type ConversationWorkspace = {
  artifacts: ConversationArtifact[];
  status: string;
  activeArtifact?: string;
  onOverviewToggle: (open: boolean) => void;
  openArtifact: (artifact: ConversationArtifact) => void;
  openFile?: (path: string) => void;
  inlineActivity: boolean;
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

function useOpenConversationFile(
  session: Session | undefined,
  activeTab: string | undefined,
  openArtifact: (artifact: ConversationArtifact) => void,
) {
  const { rpc, toast } = useApp();
  const request = useRef(0);
  const sessionId = session?.id;
  useLayoutEffect(() => () => { request.current += 1; }, [activeTab, sessionId]);
  const openFile = useCallback(async (path: string) => {
    if (!sessionId) return;
    const current = ++request.current;
    const params: ResolveSessionFileParams = { sessionId, path };
    try {
      const artifact = await rpc<ConversationArtifact>("session.resolveFile", params, { quiet: true });
      if (request.current === current) openArtifact(artifact);
    } catch {
      if (request.current === current) toast(t("文件不可用"), "error");
    }
  }, [openArtifact, rpc, sessionId, toast]);
  return session?.worktreePath || (session?.runtime === "antigravity" && session.nativeSessionId) ? openFile : undefined;
}

type ArtifactReaderState = {
  sessionId: string;
  tabs: ConversationArtifact[];
  active?: string;
};

type WorkspaceProps = {
  session?: Session;
  heading: ReactNode;
  children: ReactNode;
};

export function useConversationTabs(initialSessionId?: string) {
  const initial = useMemo<ConversationTabsState>(() => initialSessionId
    ? openConversationTab({ tabs: [] }, { kind: "session", sessionId: initialSessionId })
    : { tabs: [] }, [initialSessionId]);
  const [saved, setSaved] = useState<ConversationTabsState>();
  const state = saved ?? initial;
  const open = useCallback((tab: ConversationTab) => setSaved((previous) => openConversationTab(previous ?? initial, tab)), [initial]);
  const close = useCallback((key: string) => setSaved((previous) => closeConversationTab(previous ?? initial, key)), [initial]);
  return { ...state, initialSessionId, open, close, active: state.tabs.find((tab) => conversationTabKey(tab) === state.activeKey) };
}

type WorkspaceNavigation = {
  sessions: readonly Session[];
  tabs: ReturnType<typeof useConversationTabs>;
  changes?: ReactNode;
};

export function ConversationArtifactWorkspace({ navigation, ...props }: WorkspaceProps & { navigation?: WorkspaceNavigation }) {
  return navigation ? <TabbedConversationWorkspace {...props} navigation={navigation} /> : <LegacyConversationWorkspace {...props} />;
}

function TabbedConversationWorkspace({ session, navigation, heading, children }: WorkspaceProps & { navigation: WorkspaceNavigation }) {
  const { sessions, tabs, changes } = navigation;
  const overview = useRef<HTMLDivElement>(null);
  const strip = useRef<HTMLDivElement>(null);
  const overviewId = useId();
  const [overviewOpen, setOverviewOpen] = useState(false);
  const active = tabs.active;
  const reading = Boolean(active && active.kind !== "session");
  const owner = sessions.find((entry) => entry.id === active?.sessionId) ?? session;
  const { artifacts, status, retry } = useConversationArtifacts(owner,
    overviewOpen || active?.kind === "artifact" || active?.kind === "artifacts");
  const sessionId = session?.id;
  const openTab = tabs.open;
  const showMessages = useCallback(() => {
    if (sessionId) openTab({ kind: "session", sessionId });
  }, [openTab, sessionId]);

  useLayoutEffect(() => {
    const bar = strip.current;
    const selected = bar?.querySelector(".conversation-reader-tab[data-active]");
    if (!bar || !selected) return;
    const viewport = bar.getBoundingClientRect();
    const item = selected.getBoundingClientRect();
    if (item.left < viewport.left) bar.scrollLeft += item.left - viewport.left;
    else if (item.right > viewport.right) bar.scrollLeft += item.right - viewport.right;
  }, [tabs.activeKey]);

  function selectFromOverview(tab: ConversationTab) {
    openTab(tab);
    overview.current?.hidePopover();
  }

  const ownerId = owner?.id;
  const openArtifact = useCallback((artifact: ConversationArtifact) => {
    if (ownerId) openTab({ kind: "artifact", sessionId: ownerId, artifact });
  }, [openTab, ownerId]);
  const openFile = useOpenConversationFile(owner, tabs.activeKey, openArtifact);

  function tabLabel(tab: ConversationTab) {
    if (tab.kind === "artifact") return tab.artifact.title;
    if (tab.kind === "session") {
      return sessions.length > 1 ? sessions.find((entry) => entry.id === tab.sessionId)?.title || t("未命名会话") : t("会话");
    }
    return t(tab.kind === "changes" ? "变更" : "产物");
  }

  return (
    <div className="detail-pane conversation-workspace" data-reading={reading ? "" : undefined}>
      <ConversationWorkspaceContext.Provider value={{
        artifacts, status, openArtifact, openFile, showMessages, inlineActivity: true,
        activeArtifact: active?.kind === "artifact" ? artifactKey(active.artifact) : undefined,
        onOverviewToggle: setOverviewOpen, showExecution: false, toggleExecution: () => {},
      }}>
        <div className="conversation-workspace-heading conversation-workspace-heading--tabbed">
          {heading}
          {owner ? (
            <>
              <button type="button" className="ghost-button conversation-navigator-trigger" popoverTarget={overviewId}
                aria-haspopup="dialog" aria-expanded={overviewOpen} aria-label={t("会话概览")}>
                <span className="side-icon" data-icon="tasks" aria-hidden="true" />{t("概览")}
              </button>
              <div ref={overview} id={overviewId} role="dialog" aria-label={t("会话概览")} className="conversation-navigator" popover="auto"
                onToggle={(event) => setOverviewOpen(event.newState === "open")}>
                <section>
                  <h3>{t("会话")}</h3>
                  {sessions.map((entry) => (
                    <button type="button" key={entry.id} title={entry.title} aria-current={entry.id === owner.id ? "true" : undefined}
                      onClick={() => selectFromOverview({ kind: "session", sessionId: entry.id })}>
                      <span className="side-icon" data-icon="conversation" aria-hidden="true" />
                      <span>{entry.title || t("未命名会话")}</span>
                    </button>
                  ))}
                </section>
                <section>
                  <h3>{t("产物")}{artifacts.length ? <span>{artifacts.length}</span> : null}</h3>
                  {artifacts.slice(0, 4).map((artifact) => (
                    <button type="button" key={artifactKey(artifact)} title={artifact.path}
                      onClick={() => selectFromOverview({ kind: "artifact", sessionId: owner.id, artifact })}>
                      <span className="side-icon" data-icon="tasks" aria-hidden="true" />
                      <span>{artifact.title}</span>
                    </button>
                  ))}
                  <button type="button" onClick={() => selectFromOverview({ kind: "artifacts", sessionId: owner.id })}>
                    <span className="side-icon" data-icon="folder" aria-hidden="true" />
                    <span>{t("查看全部产物")}</span>
                  </button>
                </section>
                {changes ? (
                  <section>
                    <button type="button" onClick={() => selectFromOverview({ kind: "changes", sessionId: owner.id })}>
                      <span className="side-icon" data-icon="routing" aria-hidden="true" /><span>{t("变更")}</span>
                    </button>
                  </section>
                ) : null}
              </div>
            </>
          ) : null}
        </div>
        {tabs.tabs.length ? (
          <div ref={strip} className="conversation-workspace-tabs conversation-navigator-tabs" role="group" aria-label={t("会话视图")}>
            {tabs.tabs.map((tab) => {
              const key = conversationTabKey(tab);
              const selected = key === tabs.activeKey;
              const label = tabLabel(tab);
              const primary = tab.kind === "session" && tab.sessionId === tabs.initialSessionId;
              const backgroundSession = !selected && tab.kind === "session" ? sessions.find((entry) => entry.id === tab.sessionId) : undefined;
              const status = backgroundSession?.pendingApproval ? "waiting_approval" : backgroundSession?.status;
              const indicator = status === "waiting_approval" || status === "starting" || status === "running" ? status : undefined;
              const tabTitle = indicator ? `${label} · ${t(sessionStatusLabel[indicator])}` : label;
              return (
                <div className="conversation-reader-tab" key={key} data-active={selected ? "" : undefined}>
                  <button type="button" title={tabTitle} aria-pressed={selected} data-session-state={indicator}
                    aria-label={tabTitle}
                    onClick={() => openTab(tab)}>{label}</button>
                  {!primary ? <button type="button" className="conversation-tab-close" aria-label={t("关闭标签 {0}", label)} onClick={() => {
                    tabs.close(key);
                    requestAnimationFrame(() => strip.current?.querySelector<HTMLButtonElement>("[aria-pressed=true]")?.focus());
                  }}>×</button> : null}
                </div>
              );
            })}
          </div>
        ) : null}
        {children}
        {active?.kind === "artifacts" && owner ? (
          <ConversationArtifactIndex session={owner} artifacts={artifacts} status={status} retry={retry}
            onOpen={openArtifact} onOpenFile={openFile} />
        ) : null}
        {changes && tabs.tabs.some((tab) => tab.kind === "changes" && tab.sessionId === owner?.id) ? (
          <section className="conversation-workspace-page conversation-workspace-changes" aria-label={t("变更")}
            hidden={active?.kind !== "changes"} key={owner?.id}>{changes}</section>
        ) : null}
      </ConversationWorkspaceContext.Provider>
      {tabs.tabs.some((tab) => tab.kind === "artifact") ? (
        <section className="conversation-artifact-reader" hidden={active?.kind !== "artifact"} aria-label={t("产物预览")}>
          {tabs.tabs.map((tab) => {
            if (tab.kind !== "artifact") return null;
            const key = conversationTabKey(tab);
            const latest = tab.sessionId === owner?.id && artifacts.find((artifact) => artifactKey(artifact) === artifactKey(tab.artifact));
            const artifact = latest ? { ...latest, line: tab.artifact.line, column: tab.artifact.column } : tab.artifact;
            return (
              <div key={key} className="conversation-reader-page" hidden={key !== tabs.activeKey}>
                <ArtifactPreview key={artifact.updatedAt} artifact={artifact} sessionId={tab.sessionId} active={key === tabs.activeKey} />
              </div>
            );
          })}
        </section>
      ) : null}
    </div>
  );
}

function LegacyConversationWorkspace({ session, heading, children }: WorkspaceProps) {
  const sessionId = session?.id;
  const [overviewSession, setOverviewSession] = useState<string>();
  const [reader, setReader] = useState<ArtifactReaderState>();
  const [executionSession, setExecutionSession] = useState<string>();
  const current = reader?.sessionId === sessionId ? reader : undefined;
  const activeArtifact = current?.active;
  const reading = Boolean(activeArtifact);
  const { artifacts, status, retry } = useConversationArtifacts(session,
    Boolean(activeArtifact || (sessionId && overviewSession === sessionId)));

  const openArtifact = useCallback((artifact: ConversationArtifact) => {
    if (!sessionId) return;
    const active = artifactKey(artifact);
    setReader((previous) => {
      const tabs = previous?.sessionId === sessionId ? previous.tabs : [];
      const index = tabs.findIndex((item) => artifactKey(item) === active);
      return {
        sessionId, active,
        tabs: index < 0 ? [...tabs, artifact] : artifact.line == null ? tabs
          : tabs.map((item, offset) => offset === index ? artifact : item),
      };
    });
  }, [sessionId]);
  const openFile = useOpenConversationFile(session, activeArtifact, openArtifact);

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
    <div className="detail-pane conversation-workspace" data-reading={reading ? "" : undefined}>
      <ConversationWorkspaceContext.Provider value={{
        artifacts, status, openArtifact, openFile, activeArtifact, showMessages, inlineActivity: false,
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
          <div className="conversation-workspace-tabs" role="group" aria-label={t("会话视图")}>
            <button type="button" className="ghost-button conversation-message-tab" aria-pressed={!reading}
              title={t("返回对话")} onClick={showMessages}>
              {t("对话消息")}
            </button>
            <div className="conversation-reader-tabs" role="group" aria-label={t("已打开的产物")}>
              {current?.tabs.map((artifact) => {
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
            const latest = artifacts.find((item) => artifactKey(item) === key);
            const artifact = latest ? { ...latest, line: stored.line, column: stored.column } : stored;
            return (
              <div key={key} className="conversation-reader-page" hidden={key !== activeArtifact}>
                <ArtifactPreview key={artifact.updatedAt} artifact={artifact} sessionId={sessionId} active={key === activeArtifact} />
              </div>
            );
          })}
        </section>
      ) : null}
    </div>
  );
}

function ConversationArtifactIndex({ session, artifacts, status, retry, onOpen, onOpenFile }: {
  session: Session;
  artifacts: ConversationArtifact[];
  status: string;
  retry?: () => void;
  onOpen: (artifact: ConversationArtifact) => void;
  onOpenFile?: (path: string) => void;
}) {
  const [filesOpen, setFilesOpen] = useState(false);
  const canBrowse = session.worktreePath && !window.agenta?.remoteId && window.agenta?.listSessionFiles;
  return (
    <section className="conversation-workspace-page conversation-artifact-index" aria-label={t("产物")}>
      {canBrowse ? <button type="button" className="ghost-button" onClick={() => setFilesOpen(true)}>{t("浏览工作区文件")}</button> : null}
      {artifacts.length ? (
        <ul>
          {artifacts.map((artifact) => (
            <li key={artifactKey(artifact)}>
              <button type="button" onClick={() => onOpen(artifact)}>
                <span className="side-icon" data-icon="tasks" aria-hidden="true" />
                <span><strong>{artifact.title}</strong><small>{artifact.path}</small></span>
              </button>
            </li>
          ))}
        </ul>
      ) : <p role="status">{status}</p>}
      {retry ? <button type="button" className="ghost-button" onClick={retry}>{t("重试")}</button> : null}
      {filesOpen ? <ConversationFilesDialog session={session} close={() => setFilesOpen(false)} onOpenFile={onOpenFile} /> : null}
    </section>
  );
}

function ArtifactPreview({ artifact, sessionId, active }: { artifact: ConversationArtifact; sessionId: string; active: boolean }) {
  const { rpc, connection } = useApp();
  const [preview, setPreview] = useState<ConversationArtifactPreview>();
  const [error, setError] = useState(false);
  const [retry, setRetry] = useState(0);
  const { format, path, source, line, column } = artifact;
  const location = line ? [path, line, column].filter((part) => part != null).join(":") : path;

  useEffect(() => {
    if (format === "file" || connection !== "online" || preview) return;
    let active = true;
    setError(false);
    const params: ReadSessionArtifactParams = { sessionId, path, source };
    void rpc<ConversationArtifactPreview>("session.artifactPreview", params, { quiet: true }).then((result) => {
      if (active) setPreview(result);
    }).catch(() => { if (active) setError(true); });
    return () => { active = false; };
  }, [connection, format, path, preview, retry, rpc, sessionId, source]);

  return (
    <article className="conversation-artifact-preview" aria-label={artifact.title}>
      <header>
        <small title={location}>{location}</small>
        <ArtifactOpenOptions artifact={artifact} sessionId={sessionId} />
      </header>
      {format === "file" ? <p className="conversation-artifact-unavailable">{t("此文件格式暂无应用内预览。")}</p> : (
        <div className="conversation-artifact-content" aria-busy={!preview && !error && connection === "online"}>
          {preview ? (
            <>
              {format === "image" ? (
                /^data:image\/(png|jpeg|gif|webp);base64,/.test(preview.content)
                  ? <img className="conversation-artifact-image" alt={artifact.title} src={preview.content} />
                  : <p role="status">{t("无法预览产物")}</p>
              ) : format === "markdown" && !line ? <Markdown text={preview.content} />
                : <ArtifactSource content={preview.content} line={line ?? undefined} active={active} />}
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

function ArtifactSource({ content, line, active }: { content: string; line?: number; active: boolean }) {
  const highlighted = useRef<HTMLElement>(null);
  const lastLine = useRef<number | undefined>(undefined);
  const selection = useMemo(() => {
    if (!line) return;
    let start = 0;
    for (let cursor = 1; cursor < line; cursor += 1) {
      const next = content.indexOf("\n", start);
      if (next < 0) return;
      start = next + 1;
    }
    const end = content.indexOf("\n", start);
    return { start, end: end < 0 ? content.length : end };
  }, [content, line]);

  useLayoutEffect(() => {
    const target = highlighted.current;
    const scroll = target?.closest(".conversation-artifact-content");
    if (!active || !target || !scroll || lastLine.current === line) return;
    lastLine.current = line;
    scroll.scrollTop += target.getBoundingClientRect().top - scroll.getBoundingClientRect().top - scroll.clientHeight / 3;
  }, [active, line, selection]);

  return <pre>{selection ? (
    <>{content.slice(0, selection.start)}<mark ref={highlighted}>{content.slice(selection.start, selection.end) || " "}</mark>{content.slice(selection.end)}</>
  ) : content}</pre>;
}

const openArtifactOptions = [
  { action: "default", label: "使用默认应用打开" },
  { action: "choose", label: "选择其他应用…" },
  { action: "reveal", label: "在 Finder 中显示" },
] as const;

function ArtifactOpenOptions({ artifact, sessionId }: { artifact: ConversationArtifact; sessionId: string }) {
  const { toast } = useApp();
  const id = useId();
  const popover = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [launching, setLaunching] = useState(false);
  const bridge = window.agenta;
  if (!bridge?.openSessionArtifact || bridge.remoteId) return null;

  return (
    <>
      <button type="button" className="ghost-button conversation-artifact-open" popoverTarget={id}
        aria-haspopup="dialog" aria-expanded={open} aria-controls={id} disabled={launching}>
        {t("打开方式")}<span aria-hidden="true">⌄</span>
      </button>
      <div id={id} ref={popover} className="conversation-artifact-open-options" popover="auto" role="dialog"
        aria-label={t("打开方式")} onToggle={(event) => setOpen(event.newState === "open")}>
        {openArtifactOptions.map(({ action, label }) => (
          <button type="button" key={action} onClick={async () => {
            popover.current?.hidePopover();
            setLaunching(true);
            try { await bridge.openSessionArtifact?.(sessionId, artifact.source, artifact.path, action); }
            catch { toast(t("文件不可用"), "error"); }
            finally { setLaunching(false); }
          }}>{t(label)}</button>
        ))}
      </div>
    </>
  );
}
