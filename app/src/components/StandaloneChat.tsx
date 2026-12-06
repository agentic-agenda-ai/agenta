import { useEffect, useRef, useState } from "react";
import { t } from "../lib/i18n";
import { runtimeLabel } from "../lib/format";
import { summarizeTodoTitle } from "../lib/todos";
import type { CreateSessionParams, Session, Todo, Workspace } from "../protocol";
import { useApp } from "../state";
import { ChoiceSelect } from "./ChoiceControls";
import { ConversationArtifactWorkspace, useConversationTabs } from "./ConversationArtifacts";
import { canPromoteDirectory, PromoteConversationDialog } from "./ConversationFiles";
import { ConversationOverview, type ConversationToolAction } from "./ConversationOverview";
import { canStopConversation, ConversationApproval, ConversationComposer, TodoConversation, type ComposerSendInput } from "./TodoConversation";
import { conversationDraftKey } from "../lib/conversation-drafts";
import { useConversationActions } from "./useConversationActions";
import type { MessageTarget } from "./ConversationSearch";
import { SessionChangesPanel, reviewReference } from "./SessionChangesPanel";
import { ResizableDialog } from "./ui";
import "./standalone-chat.css";

const browseDirectory = "browse-directory";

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
}) {
  const { bootstrap, connection, eventsBySession, loadEvents, rpc, refresh, toast } = useApp();
  const currentId = session?.id;
  const archived = independent && session?.status === "archived";
  const targetSeq = messageTarget?.sessionId === currentId ? messageTarget?.seq : undefined;
  const [workspaceChoice, setWorkspaceChoice] = useState(workspaceId ?? "");
  const [pickedWorkspace, setPickedWorkspace] = useState<Workspace>();
  const [pickingDirectory, setPickingDirectory] = useState(false);
  const [agentChoice, setAgentChoice] = useState("");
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
  const group = bootstrap?.groups.find((entry) => entry.id === (groupId ?? bootstrap.settings.defaultGroupId));
  const workspaces = bootstrap?.workspaces ?? [];
  const directoryOptions = pickedWorkspace && !workspaces.some((entry) => entry.id === pickedWorkspace.id)
    ? [...workspaces, pickedWorkspace] : workspaces;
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
  const workspaceAllowed = !workspaceChoice || !group?.allowedWorkspaceIds.length || group.allowedWorkspaceIds.includes(workspaceChoice);
  const eligibleDirectory = workspaceAllowed && (!workspaceChoice || Boolean(currentWorkspace) || !independent);
  const canBrowse = Boolean(window.agenta?.pickDirectory && !window.agenta.remoteId && !group?.allowedWorkspaceIds.length);

  useEffect(() => {
    active.current = true;
    return () => { active.current = false; };
  }, []);

  useEffect(() => {
    if (pickedWorkspace && workspaces.some((entry) => entry.id === pickedWorkspace.id)) setPickedWorkspace(undefined);
  }, [pickedWorkspace, workspaces]);

  useEffect(() => {
    if (!currentId || !online) return;
    let current = true;
    setHistoryErrorId(undefined);
    void loadEvents(currentId).catch(() => {
      if (current) setHistoryErrorId(currentId);
    });
    return () => { current = false; };
  }, [currentId, online, loadEvents, historyRetry]);

  async function selectDirectory(id: string) {
    if (id !== browseDirectory) {
      setWorkspaceChoice(id);
      return;
    }
    if (pickingDirectory || !canBrowse) return;
    setPickingDirectory(true);
    let path: string | null | undefined;
    try {
      path = await window.agenta?.pickDirectory?.();
    } catch {
      toast(t("无法打开目录选择器"), "error");
    }
    try {
      if (!path || !active.current) return;
      const workspace = await rpc<Workspace>("workspace.add", { path, name: null });
      if (active.current) {
        setPickedWorkspace(workspace);
        setWorkspaceChoice(workspace.id);
      }
    } catch {
      // The RPC shows the error.
    } finally {
      setPickingDirectory(false);
    }
  }

  async function send(input: ComposerSendInput) {
    const { attachments } = input;
    const value = input.text.trim();
    if ((!value && !attachments.length) || !online || submitLock.current ||
        (!session && (!agentId || !eligibleDirectory || pickingDirectory))) return false;
    submitLock.current = true;
    setSending(true);
    if (independent && session && !input.queue && !input.expectedTurnId) setPendingSendAt(Date.now());
    try {
      if (session) {
        await rpc(input.queue ? "session.queueAdd" : input.expectedTurnId ? "session.steer" : "session.send", {
          sessionId: session.id, text: value, attachments, expectedTurnId: input.expectedTurnId,
        });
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
          todoId: null,
        };
        if (independent) {
          const payload = JSON.stringify(params);
          if (pendingCreate.current?.payload !== payload) {
            pendingCreate.current = { payload, requestId: crypto.randomUUID() };
          }
          params.requestId = pendingCreate.current.requestId;
        }
        const created = await rpc<Session>("session.create", params);
        pendingCreate.current = undefined;
        if (active.current) onStarted(created);
      }
      if (independent) void refresh().catch(() => {});
      else await refresh().catch(() => {});
      return true;
    } catch {
      // The RPC shows the error.
      return false;
    } finally {
      submitLock.current = false;
      setSending(false);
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
      value={workspaceChoice} emptyLabel={t("临时工作区")} disabled={sending || !online || pickingDirectory}
      options={[
        { value: "", label: t("临时工作区") },
        ...directoryOptions.map((entry) => ({
          value: entry.id, label: entry.name === entry.path ? entry.name : `${entry.name} · ${entry.path}`,
          summary: entry.name,
          disabled: Boolean(group?.allowedWorkspaceIds.length && !group.allowedWorkspaceIds.includes(entry.id)),
        })),
        ...(workspaceChoice && !currentWorkspace ? [{ value: workspaceChoice, label: t("当前工作区不可用"), disabled: true }] : []),
        ...(canBrowse ? [{ value: browseDirectory, label: t("选择文件夹…") }] : []),
      ]}
      onChange={(id) => void selectDirectory(id)} />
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
  const heading = !session ? null : independent ? (
    <header className="detail-header standalone-session-heading">
      <h1 className="todo-heading" title={title}>{title}</h1>
    </header>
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
      navigation={independent ? { sessions: session ? [session] : [], tabs, changes } : undefined}>
      <div className="detail-body todo-session-body" data-standalone-draft={independent && !session ? "" : undefined}>
        {historyFeedback && !events ? <div className="todo-empty-conversation">{historyFeedback}</div> : (
          <>
            <TodoConversation session={session} events={events} pendingApprovalId={archived ? undefined : session?.pendingApproval?.id}
              emptyTitle={t(independent ? "新对话" : "开始对话")}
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
          preferAgentPreset={Boolean(agentChoice)}
          events={events} connected={online} submitting={sending} stopping={stopping}
          draftKey={session ? conversationDraftKey("session", session.id) : conversationDraftKey("standalone", workspaceId ?? groupId)}
          draftPatch={actions.draftPatch}
          onDraftPatchApplied={actions.consumePatch}
          focusOnMount={targetSeq === undefined}
          onSend={send} onStop={(target) => void stop(target)}
          canSubmit={Boolean(session || (agentId && eligibleDirectory && !pickingDirectory))}
          submitBlock={!session && workspaceChoice && !currentWorkspace && independent ? t("当前工作区不可用，请选择其他工作区。") : undefined}
          workspaceIsGit={currentWorkspace?.kind === "repo"}
          workspaceName={currentWorkspace?.name}
          reviewWorkspaceId={currentWorkspace?.id}
          groupId={groupId}
          onUseTemporary={!session ? () => setWorkspaceChoice("") : undefined}
          onOpenChanges={openChanges}
        />}
      </div>
      {actions.dialog}
      {session && changesOpen ? (
        <div className="modal-backdrop" onMouseDown={() => setChangesOpen(false)}>
          <ResizableDialog className="conversation-changes-dialog" role="dialog" aria-modal aria-labelledby="chat-changes-label"
            onKeyDown={(event) => { if (event.key === "Escape" && !event.nativeEvent.isComposing) setChangesOpen(false); }}>
            <header>
              <h3 id="chat-changes-label">{t("变更")}</h3>
              <button type="button" className="ghost-button" onClick={() => setChangesOpen(false)}>{t("关闭")}</button>
            </header>
            <SessionChangesPanel session={session} events={events} preferReportedBase={Boolean(session.branch)} onFeedback={(feedback) => {
              actions.addReference(reviewReference(session.id, feedback));
              setChangesOpen(false);
            }} />
          </ResizableDialog>
        </div>
      ) : null}
      {session && projectDialog ? (
        <PromoteConversationDialog session={session} onClose={() => setProjectDialog(false)} onProject={onProject} />
      ) : null}
    </ConversationArtifactWorkspace>
  );
}
