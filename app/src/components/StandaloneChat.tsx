import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { t } from "../lib/i18n";
import { groupAllowsWorkspace, groupIsWorkspaceRestricted, runtimeLabel } from "../lib/format";
import { selectSessionInjectedMemories } from "../lib/memoryContext";
import { summarizeTodoTitle } from "../lib/todos";
import { useAddWorkspace } from "../lib/useAddWorkspace";
import type { CreateSessionParams, RuntimeKind, Session, Todo, Workspace } from "../protocol";
import { useApp } from "../state";
import { useAutoMarkSessionRead } from "../lib/notifications";
import { AddDirectoryIcon, UnsetIcon, WorkspaceBadge } from "./choiceIcons";
import { ChoiceSelect } from "./ChoiceControls";
import { ChatHeader, ChatHeaderMenu, type ChatHeaderMenuAction } from "./chat/ChatHeader";
import { DraftHero, DraftMemoryHint } from "./chat/DraftHero";
import { ConversationArtifactWorkspace, useConversationTabs } from "./ConversationArtifacts";
import { canPromoteDirectory, PromoteConversationDialog } from "./ConversationFiles";
import { ConversationOverview, type ConversationToolAction } from "./ConversationOverview";
import type { SessionRowAction } from "./StandaloneSessionActions";
import { canStopConversation, ConversationApproval, ConversationComposer, TodoConversation, type ComposerSendInput } from "./TodoConversation";
import type { DraftCheckoutChoice } from "./chat/ComposerCheckoutMenu";
import { conversationDraftKey } from "../lib/conversation-drafts";
import { useConversationActions } from "./useConversationActions";
import type { MessageTarget } from "./ConversationSearch";
import { SessionChangesPanel, reviewReference } from "./SessionChangesPanel";
import { ModalBackdrop, ResizableDialog } from "./ui";
import "./standalone-chat.css";

export default function StandaloneChat({
  session,
  independent,
  workspaceId,
  groupId,
  onStarted,
  onOpenTodo,
  onReturnToSpaceTodo,
  onProject,
  messageTarget,
  onForkedConversation,
  onRenameSession,
  onSessionAction,
}: {
  session?: Session;
  independent: boolean;
  workspaceId?: string;
  groupId?: string;
  onStarted: (session: Session) => void;
  onOpenTodo: (todo: Todo, sessionId: string) => void;
  onReturnToSpaceTodo?: () => void;
  onProject: (workspace: Workspace, sessionId: string) => void;
  messageTarget?: MessageTarget & { request: number };
  onForkedConversation?: (session: Session) => void;
  onRenameSession?: (session: Session, title: string) => Promise<boolean>;
  onSessionAction?: (session: Session, action: Extract<SessionRowAction, "pin" | "unpin" | "copy" | "restore">) => void;
}) {
  const { bootstrap, connection, eventsBySession, loadEvents, rpc, refresh, toast } = useApp();
  const { canAddDirectory, addingDirectory, addWorkspace, mergeWorkspaces } = useAddWorkspace();
  const currentId = session?.id;
  const archived = independent && session?.status === "archived";
  const targetSeq = messageTarget?.sessionId === currentId ? messageTarget?.seq : undefined;
  const [workspaceChoice, setWorkspaceChoice] = useState(workspaceId ?? "");
  const [agentChoice, setAgentChoice] = useState("");
  const [renameRequest, setRenameRequest] = useState(0);
  const [draftCheckout, setDraftCheckout] = useState<DraftCheckoutChoice>({ mode: "local" });
  useEffect(() => {
    setDraftCheckout({ mode: "local" });
  }, [workspaceChoice]);
  const [draftTarget, setDraftTarget] = useState<{ runtime?: RuntimeKind; modelId?: string }>();
  const updateDraftTarget = useCallback((target: { runtime?: RuntimeKind; modelId?: string }) => {
    setDraftTarget((prev) => (prev?.runtime === target.runtime && prev?.modelId === target.modelId ? prev : target));
  }, []);
  const [sending, setSending] = useState(false);
  const [pendingSendAt, setPendingSendAt] = useState<number>();
  const submitLock = useRef(false);
  const pendingCreate = useRef<{ payload: string; requestId: string } | undefined>(undefined);
  const [stopping, setStopping] = useState(false);
  const [historyErrorId, setHistoryErrorId] = useState<string>();
  const [historyRetry, setHistoryRetry] = useState(0);
  const [savingTodo, setSavingTodo] = useState(false);
  const [projectDialog, setProjectDialog] = useState(false);
  const [changesOpen, setChangesOpen] = useState(false);
  const tabs = useConversationTabs(currentId);
  const openChanges = session?.worktreePath
    ? () => independent ? tabs.open({ kind: "changes", sessionId: session.id }) : setChangesOpen(true)
    : undefined;
  const active = useRef(true);
  const actions = useConversationActions(session, currentId ? eventsBySession[currentId] : undefined, true, onForkedConversation);
  const events = actions.visible;
  const online = connection === "online";
  const detailBody = useRef<HTMLDivElement>(null);
  useAutoMarkSessionRead(session, online && tabs.active?.kind === "session", rpc, detailBody);
  const group = bootstrap?.groups.find((entry) => entry.id === (groupId ?? bootstrap.settings.defaultGroupId));
  const workspaces = bootstrap?.workspaces ?? [];
  const directoryOptions = mergeWorkspaces(workspaces);
  const currentWorkspace = directoryOptions.find((entry) => entry.id === (session ? session.workspaceId : workspaceChoice));
  const agents = bootstrap?.agents ?? [];
  const explicitGroup = groupId ? group : undefined;
  const options = explicitGroup
    ? agents.filter((agent) => agent.id === explicitGroup.leadAgentId ||
        bootstrap?.memberships.some((entry) => entry.groupId === explicitGroup.id && entry.agentId === agent.id))
    : agents;
  const defaultAgentId = explicitGroup?.leadAgentId ?? bootstrap?.settings.defaultAgentId;
  const agentId = session?.agentId ?? (options.find((entry) => entry.id === agentChoice)?.id ||
    options.find((entry) => entry.id === defaultAgentId)?.id || options[0]?.id);
  const agent = agents.find((entry) => entry.id === agentId);
  const heroRuntime = draftTarget?.runtime ?? agent?.runtime;
  const draftMemories = useMemo(
    () => (session
      ? undefined
      : selectSessionInjectedMemories(bootstrap?.memories ?? [], {
          groupId,
          agent,
        })),
    [agent, bootstrap?.memories, groupId, session],
  );
  const workspaceAllowed = !workspaceChoice || groupAllowsWorkspace(group, workspaceChoice);
  const eligibleDirectory = workspaceAllowed && (!workspaceChoice || Boolean(currentWorkspace) || !independent);
  const canBrowse = Boolean(canAddDirectory && !groupIsWorkspaceRestricted(group));

  useEffect(() => {
    active.current = true;
    return () => { active.current = false; };
  }, []);

  useEffect(() => {
    if (!currentId || !online) return;
    let current = true;
    setHistoryErrorId(undefined);
    void loadEvents(currentId).catch(() => {
      if (current) setHistoryErrorId(currentId);
    });
    return () => { current = false; };
  }, [currentId, online, loadEvents, historyRetry]);

  async function send(input: ComposerSendInput) {
    const { attachments } = input;
    const value = input.text.trim();
    if ((!value && !attachments.length) || !online || submitLock.current ||
        (!session && (!agentId || !eligibleDirectory || addingDirectory))) return false;
    submitLock.current = true;
    if (!session) setSending(true);
    if (independent && session && !input.queue && !input.expectedTurnId) setPendingSendAt(Date.now());
    try {
      if (session) {
        if (input.queue) {
          const queue = await rpc<import("../protocol").ConversationQueue>("session.queueAdd", {
            sessionId: session.id, text: value, attachments, expectedTurnId: input.expectedTurnId,
          }, { quiet: true });
          void refresh().catch(() => {});
          return { ok: true as const, queue };
        }
        const codexSteer = session.runtime === "codex" && Boolean(input.expectedTurnId);
        const delivery = await rpc<{ queue?: import("../protocol").ConversationQueue }>(
          input.expectedTurnId ? "session.steer" : "session.send",
          { sessionId: session.id, text: value, attachments, expectedTurnId: input.expectedTurnId,
            ...(codexSteer ? { queueIfUnavailable: true } : {}) },
          { quiet: true },
        );
        if (delivery?.queue) {
          void refresh().catch(() => {});
          return { ok: true as const, queue: delivery.queue };
        }
      } else {
        const params: CreateSessionParams = {
          title: summarizeTodoTitle(value || attachments[0]?.name || t("新对话")),
          agentId: input.agentId ?? agentId ?? null,
          groupId: groupId ?? null,
          workspaceId: workspaceChoice || null,
          temporaryWorkspace: !workspaceChoice,
          cwd: null,
          initialPrompt: value,
          attachments,
          runtimeOverride: input.runtimeOverride,
          codexOptions: input.codexOptions,
          modelOverride: input.modelOverride,
          effortOverride: input.effortOverride,
          acpOptions: input.acpOptions,
          ...(input.checkoutMode ? { checkoutMode: input.checkoutMode } : {}),
          ...(input.baseBranch ? { baseBranch: input.baseBranch } : {}),
          todoId: null,
        };
        if (independent) {
          const payload = JSON.stringify(params);
          if (pendingCreate.current?.payload !== payload) {
            pendingCreate.current = { payload, requestId: crypto.randomUUID() };
          }
          params.requestId = pendingCreate.current.requestId;
        }
        const created = await rpc<Session>("session.create", params, { quiet: true });
        pendingCreate.current = undefined;
        if (active.current) onStarted(created);
      }
      void refresh().catch(() => {});
      return true;
    } catch (error) {
      return { ok: false as const, error: error instanceof Error ? error.message : undefined };
    } finally {
      submitLock.current = false;
      if (!session) setSending(false);
      setPendingSendAt(undefined);
    }
  }

  async function stop(target: Session) {
    setStopping(true);
    try {
      await rpc("session.interrupt", { sessionId: target.id });
      await refresh();
    } catch {
      // The RPC shows the error.
    } finally {
      setStopping(false);
    }
  }

  async function approve(target: Session, approvalId: string, decision: string) {
    await rpc("session.approve", { sessionId: target.id, approvalId, decision });
    void refresh().catch(() => {});
    return true;
  }

  async function createTodo(target: Session) {
    setSavingTodo(true);
    try {
      const todo = await rpc<Todo>("session.promote", { sessionId: target.id });
      await refresh().catch(() => {});
      if (active.current) onOpenTodo(todo, target.id);
      toast(t("已升级成 Todo"), "success");
    } catch {
      // The RPC shows the error.
    } finally {
      setSavingTodo(false);
    }
  }

  const conversationTools: ConversationToolAction[] = [];
  if (session && !independent) {
    const busy = !online || savingTodo || sending;
    if (canPromoteDirectory(session, bootstrap?.home)) {
      conversationTools.push({
        label: t("转为项目…"),
        disabled: busy || canStopConversation(session) || Boolean(session.pendingApproval),
        onSelect: () => setProjectDialog(true),
      });
    }
    if (!session.todoId) conversationTools.push({
      label: t("从对话创建 Todo"),
      disabled: busy || session.status === "archived",
      onSelect: () => void createTodo(session),
    });
  }

  const linkedTodo = bootstrap?.todos.find((todo) => todo.id === session?.todoId && todo.status !== "archived");
  const directoryControl = !session && independent ? (
    <ChoiceSelect<string> className="standalone-directory composer-footer-pill" aria-label={t("执行目录")}
      value={workspaceChoice} emptyLabel={t("临时工作区")} disabled={sending || !online || addingDirectory}
      actions={canBrowse ? [{
        id: "add-directory",
        label: t("选择文件夹…"),
        icon: <AddDirectoryIcon />,
        disabled: sending || !online || addingDirectory,
        onSelect: () => void addWorkspace((workspace) => setWorkspaceChoice(workspace.id)),
      }] : undefined}
      options={[
        { value: "", label: t("临时工作区"), icon: <UnsetIcon /> },
        ...directoryOptions.map((entry) => ({
          value: entry.id,
          label: entry.name,
          detail: entry.name === entry.path ? undefined : entry.path,
          icon: <WorkspaceBadge name={entry.name} />,
          disabled: Boolean(group && !groupAllowsWorkspace(group, entry.id)),
        })),
        ...(workspaceChoice && !currentWorkspace ? [{ value: workspaceChoice, label: t("当前工作区不可用"), disabled: true }] : []),
      ]}
      onChange={setWorkspaceChoice} />
  ) : null;
  const changes = session?.worktreePath ? (
    <SessionChangesPanel session={session} events={events} preferReportedBase={Boolean(session.branch)} onFeedback={archived ? undefined : (feedback) => {
      actions.addReference(reviewReference(session.id, feedback));
      tabs.open({ kind: "session", sessionId: session.id });
    }} />
  ) : null;
  const historyFailed = Boolean(currentId && historyErrorId === currentId);
  const historyFeedback = historyFailed ? (
    <div className="conversation-feature-actions">
      <p className="capture-error" role="alert">{t("无法读取会话记录。")}</p>
      <button type="button" className="ghost-button" disabled={!online}
        onClick={() => setHistoryRetry((value) => value + 1)}>{t("重试")}</button>
    </div>
  ) : session && !events && !online ? <p role="status">{t("连接恢复后可用")}</p> : null;
  const title = session?.title.trim() || t("未命名会话");
  const headerActions: ChatHeaderMenuAction[] = [];
  if (session && independent && !archived) {
    if (onSessionAction) {
      headerActions.push({
        id: session.sidebar?.pinned ? "unpin" : "pin",
        label: t(session.sidebar?.pinned ? "取消置顶" : "置顶"),
        disabled: !online,
        onSelect: () => onSessionAction(session, session.sidebar?.pinned ? "unpin" : "pin"),
      });
      headerActions.push({
        id: "copy",
        label: t("复制会话"),
        disabled: !online,
        onSelect: () => onSessionAction(session, "copy"),
      });
    }
    if (!session.todoId) {
      headerActions.push({
        id: "todo",
        label: t("从对话创建 Todo"),
        disabled: !online || savingTodo || sending,
        onSelect: () => void createTodo(session),
      });
    }
    if (canPromoteDirectory(session, bootstrap?.home)) {
      headerActions.push({
        id: "project",
        label: t("转为项目…"),
        disabled: !online || savingTodo || sending || canStopConversation(session) || Boolean(session.pendingApproval),
        onSelect: () => setProjectDialog(true),
      });
    }
  } else if (session && independent && archived && onSessionAction) {
    headerActions.push({
      id: "restore",
      label: t("恢复会话"),
      disabled: !online,
      onSelect: () => onSessionAction(session, "restore"),
    });
  }
  if (session && independent) {
    headerActions.push({
      id: "copy-id",
      label: t("复制会话 ID"),
      onSelect: () => {
        void navigator.clipboard.writeText(session.id).then(
          () => toast(t("已复制"), "success"),
          () => toast(t("复制失败"), "error"),
        );
      },
    });
  }
  const heading = !session ? null : independent ? (
    <ChatHeader
      standaloneHeading
      title={title}
      workspaceLabel={currentWorkspace?.name ?? t("临时工作区")}
      pinned={Boolean(session.sidebar?.pinned)}
      renameRequest={renameRequest}
      canRename={Boolean(!archived && onRenameSession)}
      onRename={
        onRenameSession
          ? (nextTitle) => {
              void onRenameSession(session, nextTitle);
            }
          : undefined
      }
      showFindButton={false}
      showInlineMenu={false}
      menuActions={headerActions}
    />
  ) : (
    <header className="detail-header">
      <div className="todo-heading-row">
        <h1 className="todo-heading" title={title}>{title}</h1>
        <div className="todo-conversation-controls">
          {onReturnToSpaceTodo ? (
            <button type="button" className="ghost-button" onClick={onReturnToSpaceTodo} disabled={!online}
              title={!online ? t("连接恢复后可用") : undefined}>{t("返回协作 Todo")}</button>
          ) : linkedTodo ? (
            <button type="button" className="ghost-button" onClick={() => onOpenTodo(linkedTodo, session.id)}>
              {t("返回原 Todo")}
            </button>
          ) : null}
          <ConversationOverview key={session.id} session={session} onOpenChanges={openChanges} actions={conversationTools} />
        </div>
      </div>
      <div className="detail-meta">
        {[agent?.name, runtimeLabel[session.runtime], currentWorkspace?.name ?? t("临时工作区")]
          .filter(Boolean).join(" · ")}
      </div>
    </header>
  );

  return (
    <ConversationArtifactWorkspace session={session} heading={heading}
      navigation={independent ? {
        sessions: session ? [session] : [],
        tabs,
        changes,
        headingTrailing: session ? (
          <ChatHeaderMenu
            canRename={Boolean(!archived && onRenameSession)}
            onStartRename={() => setRenameRequest((count) => count + 1)}
            menuActions={headerActions}
          />
        ) : undefined,
      } : undefined}>
      <div ref={detailBody} className="detail-body todo-session-body" data-standalone-draft={independent && !session ? "" : undefined}>
        {historyFeedback && !events ? <div className="todo-empty-conversation">{historyFeedback}</div> : (
          <>
            <TodoConversation session={session} events={events} pendingApprovalId={archived ? undefined : session?.pendingApproval?.id}
              emptyTitle={t(independent ? "新对话" : "开始对话")}
              emptyContent={independent && !session ? (
                <DraftHero
                  compact
                  title={t("开始新对话")}
                  workspaceLabel={currentWorkspace?.name ?? t("临时工作区")}
                  subtitle={
                    agent && heroRuntime
                      ? agent.name === runtimeLabel[heroRuntime]
                        ? agent.name
                        : `${agent.name} · ${runtimeLabel[heroRuntime]}`
                      : agent?.name
                  }
                >
                  <DraftMemoryHint memoryContext={draftMemories} />
                </DraftHero>
              ) : undefined}
              pendingSendAt={pendingSendAt}
              workProgressEnabled={!stopping && tabs.active?.kind === "session"}
              targetSeq={targetSeq}
              targetRequest={messageTarget?.sessionId === currentId ? messageTarget?.request : undefined}
              {...actions.timeline} />
            {historyFeedback}
          </>
        )}
        {session?.pendingApproval && !archived ? <ConversationApproval session={session} onApprove={approve} /> : null}
        {!session && !workspaceAllowed ? <p className="capture-error" role="alert">{t("当前小组无法使用这个工作区，请更换小组或工作区。")}</p> : null}
        {archived ? <p className="standalone-archive-message" role="status">{t("已归档，恢复后可继续对话。")}</p> : <ConversationComposer
          standalone={independent} contextControl={directoryControl}
          session={session} draftAgent={agent} availableAgents={session ? agents : options} onSelectDraftAgent={setAgentChoice}
          onDraftTargetChange={updateDraftTarget}
          preferAgentPreset={Boolean(agentChoice)}
          events={events} connected={online} submitting={sending} stopping={stopping}
          draftKey={session ? conversationDraftKey("session", session.id) : conversationDraftKey("standalone", workspaceId ?? groupId)}
          draftPatch={actions.draftPatch}
          onDraftPatchApplied={actions.consumePatch}
          focusOnMount={targetSeq === undefined}
          onSend={send} onStop={(target) => void stop(target)}
          canSubmit={Boolean(session || (agentId && eligibleDirectory && !addingDirectory))}
          submitBlock={!session && workspaceChoice && !currentWorkspace && independent ? t("当前工作区不可用，请选择其他工作区。") : undefined}
          workspaceIsGit={currentWorkspace?.kind === "repo"}
          workspaceName={currentWorkspace?.name}
          workspaceDefaultBranch={currentWorkspace?.defaultBranch}
          defaultCheckoutMode="local"
          checkoutChoice={draftCheckout}
          onCheckoutChoiceChange={setDraftCheckout}
          reviewWorkspaceId={currentWorkspace?.id}
          groupId={groupId}
          onUseTemporary={!session ? () => setWorkspaceChoice("") : undefined}
          onOpenChanges={openChanges}
        />}
      </div>
      {actions.dialog}
      {session && changesOpen ? (
        <ModalBackdrop onClose={() => setChangesOpen(false)}>
          <ResizableDialog className="conversation-changes-dialog" role="dialog" aria-modal aria-labelledby="chat-changes-label">
            <header>
              <h3 id="chat-changes-label">{t("变更")}</h3>
              <button type="button" className="ghost-button" onClick={() => setChangesOpen(false)}>{t("关闭")}</button>
            </header>
            <SessionChangesPanel session={session} events={events} preferReportedBase={Boolean(session.branch)} onFeedback={(feedback) => {
              actions.addReference(reviewReference(session.id, feedback));
              setChangesOpen(false);
            }} />
          </ResizableDialog>
        </ModalBackdrop>
      ) : null}
      {session && projectDialog ? (
        <PromoteConversationDialog session={session} onClose={() => setProjectDialog(false)} onProject={onProject} />
      ) : null}
    </ConversationArtifactWorkspace>
  );
}
