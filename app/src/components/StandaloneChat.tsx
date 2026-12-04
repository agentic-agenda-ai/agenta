import { useEffect, useId, useRef, useState } from "react";
import { t } from "../lib/i18n";
import { runtimeLabel } from "../lib/format";
import { summarizeTodoTitle } from "../lib/todos";
import type { Session, Todo, Workspace } from "../protocol";
import { useApp } from "../state";
import { ChoiceSelect } from "./ChoiceControls";
import { ConversationArtifactWorkspace } from "./ConversationArtifacts";
import { canPromoteDirectory, PromoteConversationDialog } from "./ConversationFiles";
import { ConversationOverview, type ConversationToolAction } from "./ConversationOverview";
import { canStopConversation, ConversationApproval, ConversationComposer, TodoConversation, type ComposerSendInput } from "./TodoConversation";
import { conversationDraftKey } from "../lib/conversation-drafts";
import { useConversationActions } from "./useConversationActions";
import type { MessageTarget } from "./ConversationSearch";
import { SessionChangesPanel, reviewReference } from "./SessionChangesPanel";
import { ResizableDialog } from "./ui";

export default function StandaloneChat({
  session,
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
  const targetSeq = messageTarget?.sessionId === currentId ? messageTarget?.seq : undefined;
  const workspaceFieldId = useId();
  const agentFieldId = useId();
  const [workspaceChoice, setWorkspaceChoice] = useState(workspaceId ?? "");
  const [agentChoice, setAgentChoice] = useState("");
  const [sending, setSending] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [historyErrorId, setHistoryErrorId] = useState<string>();
  const [historyRetry, setHistoryRetry] = useState(0);
  const [savingTodo, setSavingTodo] = useState(false);
  const [projectDialog, setProjectDialog] = useState(false);
  const [changesOpen, setChangesOpen] = useState(false);
  const openChanges = session?.worktreePath ? () => setChangesOpen(true) : undefined;
  const active = useRef(true);
  const actions = useConversationActions(session, currentId ? eventsBySession[currentId] : undefined, true, onForkedConversation);
  const events = actions.visible;
  const online = connection === "online";
  const group = bootstrap?.groups.find((entry) => entry.id === (groupId ?? bootstrap.settings.defaultGroupId));
  const currentWorkspace = bootstrap?.workspaces.find((entry) => entry.id === (session ? session.workspaceId : workspaceChoice));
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
    if ((!value && !attachments.length) || !online || sending || (!session && (!agentId || !workspaceAllowed))) return false;
    setSending(true);
    try {
      if (session) {
        await rpc(input.queue ? "session.queueAdd" : input.expectedTurnId ? "session.steer" : "session.send", {
          sessionId: session.id, text: value, attachments, expectedTurnId: input.expectedTurnId,
        });
      } else {
        const created = await rpc<Session>("session.create", {
          title: summarizeTodoTitle(value || attachments[0]?.name || t("新对话")),
          agentId: input.agentId ?? agentId,
          groupId: groupId ?? null,
          workspaceId: workspaceChoice || null,
          temporaryWorkspace: !workspaceChoice,
          initialPrompt: value,
          attachments,
          runtimeOverride: input.runtimeOverride,
          codexOptions: input.codexOptions,
          modelOverride: input.modelOverride,
          effortOverride: input.effortOverride,
          acpOptions: input.acpOptions,
        });
        if (active.current) onStarted(created);
      }
      await refresh().catch(() => {});
      return true;
    } catch {
      // The RPC shows the error.
      return false;
    } finally {
      setSending(false);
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
  if (session) {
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
  const historyFailed = Boolean(currentId && historyErrorId === currentId);
  const historyFeedback = historyFailed ? (
    <div className="conversation-feature-actions">
      <p className="capture-error" role="alert">{t("无法读取会话记录。")}</p>
      <button type="button" className="ghost-button" disabled={!online}
        onClick={() => setHistoryRetry((value) => value + 1)}>{t("重试")}</button>
    </div>
  ) : session && !events && !online ? <p role="status">{t("连接恢复后可用")}</p> : null;

  return (
    <ConversationArtifactWorkspace session={session} heading={
      <header className="detail-header">
        <div className="todo-heading-row">
          <h1 className="todo-heading" title={session?.title}>{session?.title || t("新对话")}</h1>
          {session ? (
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
          ) : null}
        </div>
        {session ? (
          <div className="detail-meta">
            {[agent?.name, runtimeLabel[session.runtime], currentWorkspace?.name ?? t("临时工作区")]
              .filter(Boolean).join(" · ")}
          </div>
        ) : (
          <div className="conversation-draft-context">
            <div>
              <label htmlFor={workspaceFieldId} className="field-label">{t("工作区")}</label>
              <ChoiceSelect id={workspaceFieldId} value={workspaceChoice} disabled={sending}
                options={[
                  { value: "", label: t("临时工作区") },
                  ...(bootstrap?.workspaces ?? []).map((entry) => ({
                    value: entry.id, label: entry.name,
                    disabled: Boolean(group?.allowedWorkspaceIds.length && !group.allowedWorkspaceIds.includes(entry.id)),
                  })),
                ]}
                onChange={setWorkspaceChoice} />
            </div>
            <div>
              <label htmlFor={agentFieldId} className="field-label">{t("选择 Agent")}</label>
              <ChoiceSelect id={agentFieldId} value={agentId ?? ""} disabled={sending}
                options={options.map((entry) => ({ value: entry.id, label: entry.name }))}
                onChange={setAgentChoice} />
            </div>
          </div>
        )}
      </header>
    }>
      <div className="detail-body todo-session-body">
        {historyFeedback && !events ? <div className="todo-empty-conversation">{historyFeedback}</div> : (
          <>
            <TodoConversation session={session} events={events} pendingApprovalId={session?.pendingApproval?.id}
              emptyTitle={t("开始对话")}
              targetSeq={targetSeq}
              targetRequest={messageTarget?.sessionId === currentId ? messageTarget?.request : undefined}
              {...actions.timeline} />
            {historyFeedback}
          </>
        )}
        {session?.pendingApproval ? <ConversationApproval session={session} onApprove={approve} /> : null}
        {!session && !workspaceAllowed ? <p className="capture-error" role="alert">{t("当前小组无法使用这个工作区，请更换小组或工作区。")}</p> : null}
        <ConversationComposer
          key={session ? undefined : agentChoice}
          session={session} draftAgent={agent} availableAgents={session ? agents : options} onSelectDraftAgent={setAgentChoice}
          preferAgentPreset={Boolean(agentChoice)}
          events={events} connected={online} submitting={sending} stopping={stopping}
          draftKey={session ? conversationDraftKey("session", session.id) : conversationDraftKey("standalone", workspaceId ?? groupId)}
          draftPatch={actions.draftPatch}
          onDraftPatchApplied={actions.consumePatch}
          focusOnMount={targetSeq === undefined}
          onSend={send} onStop={(target) => void stop(target)}
          canSubmit={Boolean(session || (agentId && workspaceAllowed))}
          workspaceIsGit={currentWorkspace?.kind === "repo"}
          workspaceName={currentWorkspace?.name}
          reviewWorkspaceId={currentWorkspace?.id}
          groupId={groupId}
          onUseTemporary={!session ? () => setWorkspaceChoice("") : undefined}
          onOpenChanges={openChanges}
        />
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
