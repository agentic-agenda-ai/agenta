import { SharedQuickCapture } from "./SharedQuickCapture";
import { projectName } from "../lib/personalProjects";
import { t } from "../lib/i18n";
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { Priority, Quadrant, SessionCheckoutMode, Todo, TriageSuggestion, Workspace } from "../protocol";
import { useApp } from "../state";
import { groupAllowsWorkspace, priorityLabel, quadrantLabel, runtimeLabel } from "../lib/format";
import { matchInputCommand, suggestInputCommands } from "../lib/inputCommands";
import {
  captureDraftStore, sharedCaptureRejection, submitCapture, type CaptureSubmission, type SharedCaptureTarget,
} from "../lib/quickCaptureDraft";
import {
  captureCommandToken, captureDueAt, captureIsComposing, capturePlannedStartAt, completeCaptureCommand,
  captureTodoTitle, captureTodoTitleLimit, firstCaptureLine, hasCaptureContent, suggestedCaptureDate, suggestedCaptureStart,
} from "../lib/quickCaptureInput";
import { summarizeTodoTitle, temporaryWorkspaceId } from "../lib/todos";
import { AgentFormModal } from "./AgentsView";
import { AddAgentIcon, AddDirectoryIcon, AddGroupIcon, AgentBadge, ChatOnlyIcon, GroupBadge, UnsetIcon, WorkspaceBadge } from "./choiceIcons";
import { CheckoutModeField } from "./CheckoutModeField";
import { ChoiceSelect } from "./ChoiceControls";
import { GroupFormModal } from "./GroupsView";
import "./QuickCapture.css";

function draftDoneWhen(content: string, title: string): string {
  if (/周报|报告|文档|总结/.test(content)) {
    return t("产出一份可分享的文档，包含结论、关键数据和下一步；发到约定的地方。");
  }
  if (/修复|bug|错误|故障|429|5xx/.test(content)) {
    return t("问题能稳定复现，根因清楚，修复已合入，回归测试通过。");
  }
  if (/压测|性能|优化|tpot|吞吐|延迟|冷启动/.test(content)) {
    return t("给出优化前后的基线对比数据，说明是否达到目标，并记录复现命令。");
  }
  if (/调研|看看|评估|方案/.test(content)) {
    return t("给出 2-3 个可选方案、各自代价和推荐结论；先只读分析，不改线上。");
  }
  return t("完成「{0}」，并给出可验证的结果。", title);
}

export function QuickCapture({
  standalone = false,
  mode = "capture",
  workspaceId: initialWorkspaceId = "",
  groupId: initialGroupId,
  projectId: initialProjectId,
  onClose,
  onCreated,
  onOpenSessions,
  onOpenSharedTodo,
}: {
  standalone?: boolean;
  mode?: "todo" | "capture";
  workspaceId?: string;
  groupId?: string;
  projectId?: string;
  onClose?: () => void;
  onCreated?: (todo: Todo) => void;
  onOpenSessions?: (sessionId?: string) => void;
  onOpenSharedTodo?: (target: AgentaSharedTodoTarget) => void;
}) {
  const { bootstrap, connection, rpc, refresh, toast } = useApp();
  const online = connection === "online";
  const groups = bootstrap?.groups ?? [];
  const memberships = bootstrap?.memberships ?? [];
  const workspaces = bootstrap?.workspaces ?? [];
  const commands = bootstrap?.settings.inputCommands ?? [];
  const projects = bootstrap?.projects;
  const project = projects?.find((entry) => !entry.archived &&
    (initialProjectId ? entry.id === initialProjectId : entry.isDefault));
  const invalidProject = !!initialProjectId && !!bootstrap && !project;
  const store = captureDraftStore(standalone ? "standalone" : mode, initialWorkspaceId, initialGroupId, initialProjectId);
  const { draft, operation } = useSyncExternalStore(store.subscribe, store.getSnapshot);
  const { text, workspaceChoice, groupChoice } = draft;
  const busy = operation !== null;
  const awaitingRetry = draft.pending !== null && !draft.editingPending;
  const locked = busy || draft.unconfirmed || awaitingRetry;
  const [sharing, setSharing] = useState(false);
  const [sharedSelection, setSharedSelection] = useState<SharedCaptureTarget>();
  const [sharedReload, setSharedReload] = useState(0);
  const [sharedFailure, setSharedFailure] = useState("");
  const [askedToStart, setAskedToStart] = useState(false);
  const [creatingTarget, setCreatingTarget] = useState<"group" | "agent" | null>(null);
  const [showTodoOptions, setShowTodoOptions] = useState(false);
  const [showCommands, setShowCommands] = useState(false);
  const [caret, setCaret] = useState(-1);
  const [activeCommand, setActiveCommand] = useState(0);
  const commandMenuId = useId();
  const titleId = useId();
  const promptId = useId();
  const dateId = useId();
  const criteriaId = useId();
  const optionsId = useId();
  const textarea = useRef<HTMLTextAreaElement | null>(null);
  const criteriaInput = useRef<HTMLTextAreaElement | null>(null);
  const dateInput = useRef<HTMLInputElement | null>(null);
  const plannedStartInput = useRef<HTMLInputElement | null>(null);
  const caretAfterCommand = useRef<number | null>(null);
  const captureSelection = useRef<{ start: number; end: number } | null>(null);
  const composing = useRef(false);
  const mountedStore = useRef<typeof store | null>(null);

  const manualTodo = mode === "todo";
  const trimmedText = text.trim();
  const command = matchInputCommand(text, commands);
  const legacyDescription = command?.content ?? trimmedText;
  const todoContent = command?.content ?? trimmedText.replace(/^帮我[：:\s]*/u, "").trim();
  const manualTitle = manualTodo ? captureTodoTitle(todoContent) : null;
  const shortTitleInput = manualTitle?.needsShortening
    ? text.slice(0, text.lastIndexOf(todoContent)) + manualTitle.title
    : text;
  const initialPrompt = draft.initialPrompt ?? "";
  const prompt = manualTodo && hasCaptureContent(initialPrompt) ? initialPrompt : "";
  // Recovered or moved text can already include the title, including a shortened title.
  const manualBody = prompt && captureTodoTitle(prompt).title === manualTitle?.title
    ? prompt : [todoContent, prompt].filter(Boolean).join("\n\n");
  const commandLabels = {
    todo: t("只创建"),
    inbox: t("放入收件箱"),
    start: t("创建并开始"),
  };
  const commandToken = showCommands && !locked ? captureCommandToken(text, caret) : undefined;
  const commandOptions = commandToken ? suggestInputCommands(commandToken.query, commands) : [];
  const activeCommandIndex = Math.min(activeCommand, commandOptions.length - 1);
  const activeCommandId = activeCommandIndex >= 0 ? `${commandMenuId}-${activeCommandIndex}` : undefined;
  const triageText = prompt ? manualBody : command?.content ?? text;
  const saveOnly = command?.action === "todo";
  const sendToInbox = command?.action === "inbox";
  const startCommand = command?.action === "start";
  const allowsWorkspace = (group: (typeof groups)[number], id: string) =>
    groupAllowsWorkspace(group, id);
  const agents = bootstrap?.agents ?? [];
  const chosenGroup = command && groupChoice === "chat" ? null : groupChoice;
  const chosenGroupInfo = chosenGroup && !chosenGroup.startsWith("agent:")
    ? groups.find((group) => group.id === chosenGroup)
    : undefined;
  const wantsChat = !command && mode === "capture" && /^只开个会话/.test(trimmedText);
  const projectTodo = project && !sendToInbox && !(chosenGroup === "chat" || (chosenGroup === null && wantsChat));
  const inferredWorkspace = !manualTodo && !sendToInbox && !projectTodo
    ? workspaces.find((entry) => entry.name.trim() && triageText.includes(entry.name))
    : undefined;
  const defaultDirectory = workspaces.find((entry) => entry.id === bootstrap?.settings.defaultWorkspaceId);
  const inheritedWorkspace = !sendToInbox && !projectTodo && defaultDirectory &&
    (!chosenGroupInfo || allowsWorkspace(chosenGroupInfo, defaultDirectory.id)) ? defaultDirectory : undefined;
  const missingProjectDirectory = !!(projectTodo && project.workspaceId &&
    project.workspaceId !== temporaryWorkspaceId && !workspaces.some((entry) => entry.id === project.workspaceId));
  const selectedWorkspaceId = workspaceChoice ?? (projectTodo && !missingProjectDirectory ? project.workspaceId : undefined)
    ?? inferredWorkspace?.id ?? inheritedWorkspace?.id ?? temporaryWorkspaceId;
  const temporaryWorkspace = selectedWorkspaceId === temporaryWorkspaceId;
  const workspaceId = temporaryWorkspace ? null : selectedWorkspaceId;
  const workspace = workspaces.find((entry) => entry.id === workspaceId);
  const invalidWorkspace = !!workspaceId && !workspace;
  const canUseWorkspace = (group: (typeof groups)[number]) =>
    !workspaceId || allowsWorkspace(group, workspaceId);
  const eligible = (id?: string | null) => groups.find((group) => group.id === id && canUseWorkspace(group))?.id;
  // Preview and quick start share one lookup. Changing input or reconnecting retires
  // both the result and any intent to start, even if the text later changes back.
  const lookup = useMemo(() => {
    let request: Promise<TriageSuggestion | null> | undefined;
    return () => request ??= rpc<TriageSuggestion>("router.suggest", { text: triageText, workspaceId }, { quiet: true })
      .catch(() => null)
      .finally(() => { request = undefined; });
  }, [rpc, store, text, triageText, workspaceId, workspace, online, sharing, bootstrap?.router, bootstrap?.groups,
    bootstrap?.settings.defaultGroupId, project]);
  const [triage, setTriage] = useState<{ lookup: typeof lookup; suggestion: TriageSuggestion | null }>();
  const [pendingStart, setPendingStart] = useState<{ lookup: typeof lookup; draft: typeof draft }>();
  const routing = pendingStart?.lookup === lookup && pendingStart.draft === draft;
  const suggestion = !sendToInbox && triage?.lookup === lookup ? triage.suggestion : undefined;
  const routedGroupId = manualTodo || saveOnly ? undefined : eligible(suggestion?.groupId);
  // The router still includes legacy directory defaults and wildcard rules in its suggestion.
  const explicitRule = routedGroupId && bootstrap?.router?.rules.some((rule) =>
    rule.enabled && rule.groupId === routedGroupId && suggestion?.reason === `命中路由规则「${rule.name}」` &&
    !(rule.matchKind === "keyword" && rule.matchValue.trim() === "*"));
  const projectDefaultAgentId = projectTodo && project.defaultAgentId &&
    agents.some((agent) => agent.id === project.defaultAgentId)
    ? project.defaultAgentId
    : undefined;
  const suggestedGroupId = projectTodo
    ? (explicitRule ? routedGroupId : undefined) ?? eligible(project.defaultGroupId) ??
      (projectDefaultAgentId ? undefined
        : (workspace || (project.isDefault && !initialProjectId) ? routedGroupId : undefined) ??
          eligible(workspace?.defaultGroupId))
    : routedGroupId ?? eligible(workspace?.defaultGroupId) ?? eligible(bootstrap?.settings.defaultGroupId);
  const suggestedTarget = suggestedGroupId ?? (projectDefaultAgentId ? `agent:${projectDefaultAgentId}` : "");
  const target = chosenGroup ?? (wantsChat ? "chat" : suggestedTarget);
  const chat = target === "chat";
  const directAgentId = !chat && target.startsWith("agent:") ? target.slice(6) : null;
  const directAgent = directAgentId ? agents.find((agent) => agent.id === directAgentId) : undefined;
  const groupId = chat || !target || directAgentId ? null : target;
  const targetGroup = groups.find((group) => group.id === groupId);
  const invalidGroup = !sendToInbox && !!groupId && (!targetGroup || !canUseWorkspace(targetGroup));
  const invalidAgent = !sendToInbox && !!directAgentId && !directAgent;
  const content = !command && chat
    ? trimmedText.replace(/^只开个会话[：:\s]*/u, "").trim()
    : todoContent;
  const title = manualTitle?.title ?? summarizeTodoTitle(firstCaptureLine(content));
  const taskBody = manualTodo ? manualBody : content;
  const suggestedDoneWhen = title ? draftDoneWhen(taskBody, title) : "";
  const doneWhen = draft.doneWhen ?? suggestedDoneWhen;
  const date = draft.dueDate ?? suggestedCaptureDate(taskBody);
  const dueAt = captureDueAt(date);
  const plannedStartAt = capturePlannedStartAt(draft.plannedStart);
  const todoFields = !chat && !sendToInbox;
  const invalidDates = !todoFields ? ""
    : (date && !dueAt) || (draft.plannedStart && !plannedStartAt)
      ? t("请更正或清除无效的日期。")
      : dueAt && plannedStartAt && Date.parse(plannedStartAt) > Date.parse(dueAt)
        ? t("计划开始时间必须早于或等于截止时间。") : "";
  const startSuggestion = !manualTodo && !chat && !sendToInbox && !saveOnly && !locked && !draft.plannedStart
    ? suggestedCaptureStart(content) : "";
  const choosingCommand = (!command && commandOptions.length > 0) || (commands.length > 0 && trimmedText === "/");
  const noEligibleGroups = !groups.some(canUseWorkspace);
  const needsCommandBody = !!command && !title;
  const needsLookup = !!title && !manualTodo && todoFields && !saveOnly && chosenGroup === null && !noEligibleGroups && !suggestion;
  const canStart = (Boolean(groupId && !invalidGroup) || Boolean(directAgent && !invalidAgent)) && !saveOnly;
  const canRequestStart = canStart || needsLookup;
  const needsGroup = !invalidGroup && !invalidAgent && !canRequestStart && !!title && (startCommand || (!command && !chat && askedToStart));
  const canSubmit = !!title && !manualTitle?.needsShortening && !invalidProject && !invalidWorkspace && !invalidGroup && !invalidAgent && !invalidDates &&
    !choosingCommand && (!startCommand || canRequestStart)
    && !locked && online;
  const isGitWorkspace = !sendToInbox && !temporaryWorkspace && workspace?.kind === "repo";
  const inheritedCheckoutMode: SessionCheckoutMode = chat
    ? "local"
    : (projectTodo ? project.defaultCheckoutMode : undefined)
      ?? bootstrap?.settings.defaultTodoCheckoutMode
      ?? "worktree";
  const effectiveCheckoutMode: SessionCheckoutMode = draft.checkoutMode ?? inheritedCheckoutMode;
  const effectiveBaseBranch =
    isGitWorkspace && effectiveCheckoutMode === "worktree"
      ? (draft.baseBranch?.trim() || null)
      : null;
  const primaryLabel = command ? commandLabels[command.action]
    : manualTodo ? t("创建 Todo") : chat ? t("开始对话") : t("只创建");

  useLayoutEffect(() => {
    if (manualTodo && draft.initialPrompt === null) {
      store.edit({ text: shortTitleInput, initialPrompt: legacyDescription });
    }
  }, [manualTodo, draft.initialPrompt, shortTitleInput, legacyDescription, store]);

  useLayoutEffect(() => {
    mountedStore.current = store;
    const input = textarea.current;
    if (input) {
      const end = input.value.length;
      input.setSelectionRange(end, end);
      input.focus();
    }
    const off = standalone ? window.agenta?.onCaptureFocus?.(() => {
      textarea.current?.focus();
    }) : undefined;
    // Electron hides the capture window without unmounting it.
    const onVisibilityChange = () => { if (document.hidden) setPendingStart(undefined); };
    if (standalone) document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      mountedStore.current = null;
      off?.();
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [standalone, store]);

  useLayoutEffect(() => {
    composing.current = false;
    const input = textarea.current;
    if (captureSelection.current) {
      input?.setSelectionRange(captureSelection.current.start, captureSelection.current.end);
    }
    input?.focus();
  }, [sharing]);

  useLayoutEffect(() => {
    const position = caretAfterCommand.current;
    if (position === null) return;
    textarea.current?.setSelectionRange(position, position);
    caretAfterCommand.current = null;
  }, [text]);

  useEffect(() => {
    if (activeCommandId) document.getElementById(activeCommandId)?.scrollIntoView({ block: "nearest" });
  }, [activeCommandId, text]);

  useEffect(() => {
    if (manualTodo && invalidDates) setShowTodoOptions(true);
  }, [manualTodo, invalidDates]);

  useEffect(() => {
    if (!online || sharing || !title || choosingCommand || invalidProject || invalidWorkspace || chat || sendToInbox || locked ||
      suggestion || (!routing && (triageText.trim().length < 2 || suggestion === null))) return;
    let cancelled = false;
    async function resolveRoute() {
      const result = await lookup();
      if (cancelled) return;
      // No match is a valid route to the configured default. A failed lookup
      // or a group we can no longer use must never silently choose another team.
      const usable = result && (result.groupId === null || eligible(result.groupId)) ? result : null;
      setTriage({ lookup, suggestion: usable });
      if (routing && !usable) {
        setPendingStart(undefined);
        toast(t("无法确认自动分派，未创建 Todo。请重试或手动选择执行者。"), "error");
      }
    }
    const handle = routing ? undefined : window.setTimeout(resolveRoute, 250);
    if (routing) void resolveRoute();
    return () => {
      cancelled = true;
      window.clearTimeout(handle);
    };
  }, [lookup, triageText, chat, sendToInbox, title, choosingCommand, sharing, invalidProject, invalidWorkspace,
    online, locked, suggestion, routing, toast]);

  useEffect(() => {
    if (!pendingStart) return;
    if (routing && canSubmit) {
      if (!suggestion) return;
      // Submit through the same render that resolved the form's target and priority.
      void submit(true);
    }
    setPendingStart(undefined);
  }, [pendingStart, routing, canSubmit, suggestion]);

  function close() {
    setPendingStart(undefined);
    if (standalone) window.agenta?.closeCapture();
    onClose?.();
  }

  function openSessions(sessionId?: string) {
    setPendingStart(undefined);
    if (standalone) window.agenta?.openStandaloneSessions(sessionId);
    else onOpenSessions?.(sessionId);
    close();
  }

  async function addWorkspace() {
    if (!store.acquireWorkspace()) return;
    try {
      const path = await window.agenta?.pickDirectory?.();
      if (!path) return;
      const added = await rpc<Workspace>("workspace.add", { path, name: null });
      await refresh();
      store.edit({ workspaceChoice: added.id });
    } catch {
      // RPC failures are shown by useApp.
    } finally {
      store.release();
    }
  }

  function newSubmission(start: boolean): CaptureSubmission {
    const requestId = crypto.randomUUID();
    const kind = manualTodo ? "manual" : "capture";
    if (sendToInbox) {
      return { method: "inbox.capture", params: { requestId, text: taskBody, workspaceId, kind } };
    }
    if (chat) {
      return {
        method: "session.create",
        params: {
          requestId, title, workspaceId, temporaryWorkspace, initialPrompt: content,
          ...(isGitWorkspace && effectiveCheckoutMode !== "local" ? { checkoutMode: effectiveCheckoutMode } : {}),
          ...(effectiveBaseBranch ? { baseBranch: effectiveBaseBranch } : {}),
          todoId: null, agentId: null, groupId: null, cwd: null,
        },
      };
    }
    const parsedTags = Array.from(
      new Set(draft.tagsText.split(/[,，]/).map((tag) => tag.trim()).filter(Boolean)),
    );
    return {
      method: "todo.create",
      start: startCommand || (start && !command),
      params: {
        requestId,
        title,
        description: manualTodo ? prompt : legacyDescription,
        doneWhen: doneWhen.trim() || null,
        status: groupId || directAgentId ? "ready" : "unscheduled",
        priority: draft.priority ?? suggestion?.priority ?? "medium",
        quadrant: draft.quadrant ?? suggestion?.quadrant ?? "not_urgent_important",
        dueAt,
        plannedStartAt,
        ...(project ? { projectId: project.id } : {}),
        groupId,
        assigneeAgentId: directAgentId ?? null,
        workspaceIds: workspaceId ? [workspaceId] : [],
        temporaryWorkspace,
        ...(isGitWorkspace ? { checkoutMode: effectiveCheckoutMode } : {}),
        ...(effectiveBaseBranch ? { baseBranch: effectiveBaseBranch } : {}),
        source: {
          kind,
          label: manualTodo ? "手动" : "快速录入",
          url: null,
          externalId: null,
          detail: null,
        },
        tags: parsedTags.length ? parsedTags : null,
        parentId: null,
      },
    };
  }

  async function submit(start?: boolean) {
    if (!online) return;
    if (start !== undefined) {
      if (!canSubmit || store.getSnapshot().draft !== draft) return;
      if ((startCommand || start) && needsLookup) {
        if (!routing) setPendingStart({ lookup, draft });
        return;
      }
      if (start && !command && !chat && !canStart) {
        setAskedToStart(true);
        return;
      }
    }
    const submission = store.beginSubmission(start === undefined ? undefined : newSubmission(start));
    if (!submission) return;
    setShowCommands(false);
    try {
      const result = await submitCapture(submission, rpc, () => store.edit({ todoSaved: true }));
      store.clear();
      if (result.kind === "inbox") {
        toast(t("已放入收件箱"), "success");
        if (mountedStore.current === store) close();
        return;
      }
      const status = result.session?.status;
      const needsReview = status === "failed" || status === "interrupted" || status === "archived";
      if (result.kind === "chat") {
        if (needsReview) toast(t("会话已保存，请打开查看状态。"), "info");
        if (mountedStore.current === store) openSessions(result.session.id);
        return;
      }
      if (needsReview || status === "starting") {
        toast(t("Todo 已创建，请在详情中查看会话状态。"), "info");
      } else {
        toast(result.session ? t("已创建并开始") : t("Todo 已创建"), "success");
      }
      if (mountedStore.current === store) {
        onCreated?.(result.todo);
        if (standalone) window.agenta?.notifyCreated(result.todo.id);
        close();
      }
    } catch {
      // Keep the same operation available even if a later step lost its reply.
      if (mountedStore.current === store) textarea.current?.focus();
    } finally {
      store.release();
    }
  }

  async function saveShared({ spaceId, projectId, spaceName, projectName }: SharedCaptureTarget,
    fields: { title: string; description: string; doneWhen: string }) {
    if (!store.beginSharedSubmission({ spaceId, projectId, spaceName, projectName })) return;
    setSharedFailure("");
    let todo: { id: string };
    try {
      todo = await rpc<{ id: string }>("space.todoCreate", { spaceId, projectId, ...fields });
      if (typeof todo?.id !== "string" || !todo.id) throw new Error("Missing shared Todo ID");
      store.clear();
    } catch (error) {
      const rejection = sharedCaptureRejection(error);
      if (rejection) {
        store.edit({ unconfirmed: false, sharedReview: null });
        if (mountedStore.current === store) {
          setSharedFailure(t(rejection));
          setSharedReload((value) => value + 1);
        }
      } else if (mountedStore.current === store) {
        setSharing(false);
      }
      return;
    } finally {
      store.release();
    }
    if (mountedStore.current === store) {
      const target = { spaceId, projectId, todoId: todo.id, spaceName, projectName };
      if (standalone) window.agenta?.openSharedTodo?.(target);
      else onOpenSharedTodo?.(target);
      setSharedSelection(undefined);
      setSharing(false);
      close();
    }
  }

  function updateCaret(input: HTMLTextAreaElement) {
    captureSelection.current = { start: input.selectionStart, end: input.selectionEnd };
    setCaret(input.selectionStart === input.selectionEnd ? input.selectionEnd : -1);
  }

  function changeText(value: string) {
    const cleared = !manualTodo && hasCaptureContent(text) && !hasCaptureContent(value);
    store.edit(
      cleared
        ? { text: value, doneWhen: null, dueDate: null, plannedStart: "", priority: null, quadrant: null, tagsText: "" }
        : { text: value },
    );
    setAskedToStart(false);
  }

  function moveTitleToPrompt() {
    caretAfterCommand.current = shortTitleInput.length;
    store.edit({
      text: shortTitleInput,
      initialPrompt: [command?.content ?? text, initialPrompt].filter(Boolean).join("\n\n"),
    });
    textarea.current?.focus();
  }

  function changeWorkspace(workspaceChoice: string | null) {
    store.edit({ workspaceChoice, baseBranch: null });
  }

  function switchCapture(shared: boolean) {
    if (textarea.current) updateCaret(textarea.current);
    setSharing(shared);
  }

  function selectCommand(prefix: string) {
    if (!commandToken) return;
    const completed = completeCaptureCommand(text, commandToken, prefix);
    const input = textarea.current;
    input?.focus();
    if (completed.text === text) input?.setSelectionRange(completed.caret, completed.caret);
    else caretAfterCommand.current = completed.caret;
    store.edit({ text: completed.text });
    setShowCommands(false);
  }

  function onPanelKeyDown(event: React.KeyboardEvent<HTMLDivElement>) {
    if (creatingTarget || event.key !== "Escape" || event.defaultPrevented) return;
    event.stopPropagation();
    if (composing.current || captureIsComposing(event.nativeEvent)) return;
    event.preventDefault();
    if (event.repeat) return;
    if (commandOptions.length) setShowCommands(false);
    else close();
  }

  function onInputKeyDown(event: React.KeyboardEvent<HTMLTextAreaElement>) {
    if (composing.current || captureIsComposing(event.nativeEvent)) return;
    if (commandOptions.length && !event.shiftKey && !event.metaKey && !event.ctrlKey && !event.altKey) {
      if (event.key === "Enter" || event.key === "Tab") {
        event.preventDefault();
        if (!event.repeat) selectCommand(commandOptions[activeCommandIndex].prefix);
        return;
      }
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        const step = event.key === "ArrowDown" ? 1 : -1;
        setActiveCommand((activeCommandIndex + step + commandOptions.length) % commandOptions.length);
        return;
      }
    }
    if (event.key === "Enter" && !event.shiftKey && !event.altKey) {
      event.preventDefault();
      if (!event.repeat && !routing) void submit(event.metaKey || event.ctrlKey);
    }
  }

  if (sharing) {
    return <SharedQuickCapture text={text} doneWhen={draft.doneWhen ?? ""} busy={busy}
      inputRef={textarea} composing={composing} selection={sharedSelection} reload={sharedReload} failure={sharedFailure}
      onSelection={(target) => { setSharedSelection(target); setSharedFailure(""); }}
      onSelect={(event) => updateCaret(event.currentTarget)}
      onText={changeText} onDoneWhen={(doneWhen) => store.edit({ doneWhen })}
      onBack={() => switchCapture(false)} onSave={saveShared} />;
  }

  const projectDisplayName = projectTodo ? projectName(project, t("个人待办")) : "";
  const projectField = projectTodo ? (
    <div className="capture-project">
      <span className={manualTodo ? "field-label" : undefined}>{t("所属项目")}</span>
      <strong title={manualTodo ? projectDisplayName : undefined}>{projectDisplayName}</strong>
    </div>
  ) : null;
  const suggestedCriteria = draft.doneWhen === null ? suggestedDoneWhen : "";
  const blankCriteria = draft.doneWhen === "" && Boolean(suggestedDoneWhen);
  const criteriaStatus = suggestedCriteria ? t("将使用建议") : blankCriteria ? t("已留空") : "";
  const criteria = (
    <div className="capture-criteria">
      <div className="capture-criteria-header">
        <label className="field-label" htmlFor={criteriaId}>{t("完成标准")}</label>
        {suggestedDoneWhen || draft.doneWhen ? (
          <div className="capture-criteria-feedback">
            {criteriaStatus ? <span className="capture-criteria-hint" id={`${criteriaId}-hint`}>{criteriaStatus}</span> : null}
            <button
              type="button"
              className="capture-criteria-action"
              aria-label={t(blankCriteria ? "使用建议的完成标准" : "清除完成标准")}
              aria-describedby={criteriaStatus ? `${criteriaId}-hint` : undefined}
              aria-controls={criteriaId}
              disabled={locked}
              onClick={() => {
                store.edit({ doneWhen: blankCriteria ? null : "" });
                if (!suggestedDoneWhen) criteriaInput.current?.focus();
              }}
            >{t(blankCriteria ? "使用建议" : suggestedCriteria ? "留空" : "清空")}</button>
          </div>
        ) : null}
      </div>
      <textarea
        id={criteriaId}
        ref={criteriaInput}
        className="textarea"
        readOnly={locked}
        value={draft.doneWhen ?? ""}
        aria-describedby={criteriaStatus ? `${criteriaId}-hint` : undefined}
        onChange={(event) => store.edit({ doneWhen: event.currentTarget.value })}
        placeholder={suggestedCriteria || t("怎样算做完？")}
      />
    </div>
  );
  const schedule = (
    <>
      <div className="capture-dates capture-schedule">
        <div className="capture-due">
          <label htmlFor={`${dateId}-planned`} className="field-label">{t("计划开始")}</label>
          <div className="capture-date-controls">
            <input
              id={`${dateId}-planned`}
              ref={plannedStartInput}
              className="text-input"
              type="datetime-local"
              value={draft.plannedStart}
              disabled={locked}
              aria-describedby={invalidDates ? `${dateId}-error` : undefined}
              onChange={(event) => store.edit({ plannedStart: event.currentTarget.value })}
            />
            {draft.plannedStart ? (
              <button type="button" className="ghost-button" disabled={locked}
                aria-label={t("清除计划开始时间")} onClick={() => {
                  store.edit({ plannedStart: "" });
                  plannedStartInput.current?.focus();
                }}>{t("清空")}</button>
            ) : null}
          </div>
        </div>
        <div className="capture-due">
          <label htmlFor={dateId} className="field-label">{t("截止时间")}</label>
          <div className="capture-date-controls">
            <input
              id={dateId}
              ref={dateInput}
              className="text-input"
              type="date"
              value={date}
              disabled={locked}
              aria-describedby={invalidDates ? `${dateId}-error` : undefined}
              onChange={(event) => store.edit({ dueDate: event.currentTarget.value })}
            />
            {date ? (
              <button type="button" className="ghost-button" disabled={locked}
                aria-label={t("清除截止日期")} onClick={() => {
                  store.edit({ dueDate: "" });
                  dateInput.current?.focus();
                }}>{t("清空")}</button>
            ) : null}
          </div>
        </div>
      </div>
      {startSuggestion ? (
        <button type="button" className="ghost-button capture-start-suggestion" onClick={() => {
          store.edit({ plannedStart: startSuggestion });
          plannedStartInput.current?.focus();
        }}>{t("采用计划开始建议 {0}", startSuggestion.replace("T", " "))}</button>
      ) : null}
    </>
  );
  const optionsSummary = manualTodo && !showTodoOptions ? [
    draft.doneWhen !== null && `${t("完成标准")} ${criteriaStatus || draft.doneWhen}`,
    plannedStartAt && `${t("计划开始")} ${draft.plannedStart.replace("T", " ")}`,
    dueAt && `${t("截止时间")} ${date}`,
    draft.priority && t(priorityLabel[draft.priority]),
    draft.quadrant && t(quadrantLabel[draft.quadrant]),
    draft.tagsText.trim(),
  ].filter(Boolean).join(" · ") : "";

  return (
    <>
      <div className={manualTodo ? "capture-panel todo-create" : "capture-panel"} onKeyDown={onPanelKeyDown}>
      {manualTodo ? (
        <div className="modal-head">
          <h2 id="todo-create-title">{t("新建 Todo")}</h2>
          <button type="button" className="close" onClick={close} aria-label={t("关闭")}>
            <span aria-hidden="true">×</span>
          </button>
        </div>
      ) : null}
      <div className="capture-content">
        <div className="capture-input">
          {!manualTodo ? <span className="plus" aria-hidden="true">＋</span> : null}
          <div className="capture-command-field">
            {manualTitle ? (
              <div className="capture-title-header">
                <label className="field-label" htmlFor={titleId}>{t("短标题")}</label>
                <span className="capture-title-count" id={`${titleId}-count`}>
                  {t("{0}/{1} 字", manualTitle.length, captureTodoTitleLimit)}
                </span>
              </div>
            ) : null}
            <textarea
              ref={textarea}
              id={manualTodo ? titleId : undefined}
              value={text}
              readOnly={locked}
              onChange={(event) => {
                const input = event.currentTarget;
                changeText(input.value);
                updateCaret(input);
                setActiveCommand(0);
                setShowCommands(true);
              }}
              onFocus={(event) => {
                updateCaret(event.currentTarget);
                setShowCommands(true);
              }}
              onSelect={(event) => updateCaret(event.currentTarget)}
              onBlur={() => setShowCommands(false)}
              onCompositionStart={() => { composing.current = true; }}
              onCompositionEnd={() => { composing.current = false; }}
              onKeyDown={onInputKeyDown}
              aria-label={manualTodo ? undefined : sendToInbox ? t("收件箱内容") : chat ? t("第一条消息") : t("Todo 内容")}
              aria-autocomplete={commands.length ? "list" : undefined}
              aria-controls={activeCommandId ? commandMenuId : undefined}
              aria-activedescendant={activeCommandId}
              aria-required={manualTodo || undefined}
              aria-invalid={manualTitle?.needsShortening || undefined}
              aria-describedby={[
                manualTitle && `${titleId}-count`,
                manualTitle?.needsShortening && `${titleId}-error`,
                needsCommandBody && !locked && `${commandMenuId}-body`,
              ].filter(Boolean).join(" ") || undefined}
              placeholder={commands.length ? t("输入任务，或键入 / 选择指令") : t("想完成什么？")}
              rows={manualTitle && !manualTitle.needsShortening ? 1 : 2}
              wrap={manualTitle && !manualTitle.needsShortening ? "off" : undefined}
            />
            {manualTitle?.needsShortening ? (
              <div className="capture-title-validation">
                <p className="capture-error" id={`${titleId}-error`} role="alert">
                  {t("标题须为单行，最多 {0} 个字符。", captureTodoTitleLimit)}
                </p>
                <button type="button" className="capture-criteria-action" disabled={locked} onClick={moveTitleToPrompt}>
                  {t("将全文移入初始提示词")}
                </button>
              </div>
            ) : null}
            {activeCommandId ? (
              <div className="capture-command-menu" id={commandMenuId} role="listbox" aria-label={t("输入指令")}>
                {commandOptions.map(({ prefix, action }, index) => (
                  <button
                    key={prefix}
                    id={`${commandMenuId}-${index}`}
                    type="button"
                    role="option"
                    aria-selected={index === activeCommandIndex}
                    tabIndex={-1}
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => selectCommand(prefix)}
                  >
                    <span>{prefix}</span>
                    <span>{commandLabels[action]}</span>
                  </button>
                ))}
              </div>
            ) : null}
          </div>
        </div>
        <div className="capture-body">
          {needsCommandBody && !locked ? (
            <p id={`${commandMenuId}-body`} className="capture-error" role="status">{t("请在指令后输入内容。")}</p>
          ) : null}
          {manualTodo ? (
            <div className="capture-initial-prompt">
              <label className="field-label" htmlFor={promptId}>{t("初始提示词（可选）")}</label>
              <textarea
                id={promptId}
                className="textarea"
                rows={2}
                value={initialPrompt}
                readOnly={locked}
                onChange={(event) => store.edit({ initialPrompt: event.currentTarget.value })}
                onCompositionStart={() => { composing.current = true; }}
                onCompositionEnd={() => { composing.current = false; }}
                onKeyDown={(event) => {
                  if (event.metaKey || event.ctrlKey) onInputKeyDown(event);
                }}
              />
            </div>
          ) : null}
          {!manualTodo && (projectTodo || (todoFields && title)) ? (
            <div className="capture-meta">
              {projectField}
              {todoFields && title ? (
                <div className="capture-fields">
                  <div className="capture-field ai">
                    <b>{t("优先级")}</b>
                    {t(priorityLabel[suggestion?.priority ?? "medium"])}
                  </div>
                  <div className="capture-field ai">
                    <b>{t("象限")}</b>
                    {t(quadrantLabel[suggestion?.quadrant ?? "not_urgent_important"])}
                  </div>
                </div>
              ) : null}
            </div>
          ) : null}
          <div className={sendToInbox ? "capture-context capture-context-inbox" : "capture-context"}>
            {manualTodo ? projectField : null}
            <div>
              <label htmlFor="capture-workspace" className="field-label">{t(projectTodo ? "执行目录" : "工作区")}</label>
              <ChoiceSelect
                id="capture-workspace"
                value={selectedWorkspaceId}
                disabled={locked}
                actions={window.agenta?.pickDirectory && !window.agenta.remoteId ? [{
                  id: "add-directory",
                  label: t(projectTodo ? "添加执行目录…" : "添加工作区…"),
                  icon: <AddDirectoryIcon />,
                  disabled: locked || !online,
                  onSelect: () => void addWorkspace(),
                }] : undefined}
                options={[
                  { value: temporaryWorkspaceId, label: t("临时工作区"), icon: <UnsetIcon /> },
                  ...(invalidWorkspace ? [{ value: selectedWorkspaceId, label: t("当前工作区不可用"), disabled: true }] : []),
                  ...workspaces.map((entry) => ({
                    value: entry.id,
                    label: entry.id === defaultDirectory?.id ? t("默认工作区 · {0}", entry.name) : entry.name,
                    detail: entry.path,
                    icon: <WorkspaceBadge name={entry.name} />,
                  })),
                ]}
                onChange={changeWorkspace}
              />
            </div>
            {!sendToInbox ? <div>
              <label htmlFor="capture-target" className="field-label">{t("交给谁")}</label>
              <ChoiceSelect
                id="capture-target"
                value={target}
                disabled={locked}
                actions={[
                  {
                    id: "create-group",
                    label: t("新建小组…"),
                    icon: <AddGroupIcon />,
                    disabled: locked || !online,
                    onSelect: () => setCreatingTarget("group"),
                  },
                  {
                    id: "create-agent",
                    label: t("新建 Agent…"),
                    icon: <AddAgentIcon />,
                    disabled: locked || !online,
                    onSelect: () => setCreatingTarget("agent"),
                  },
                ]}
                options={[
                  { value: "", label: t("未分配"), icon: <UnsetIcon /> },
                  ...(chosenGroup !== null ? [{ value: "automatic", label: t("恢复自动选择小组"), icon: <UnsetIcon /> }] : []),
                  ...(groupId && !targetGroup ? [{ value: groupId, label: t("当前小组不可用"), disabled: true }] : []),
                  ...(directAgentId && !directAgent ? [{ value: `agent:${directAgentId}`, label: t("当前 Agent 不可用"), disabled: true }] : []),
                  ...groups.map((group) => {
                    const memberCount = memberships.filter((entry) => entry.groupId === group.id).length || 1;
                    const defaultNote = projectTodo
                      ? (project.defaultGroupId === group.id ? t("项目默认") : "")
                      : (workspace?.defaultGroupId === group.id ? t("工作区默认") : "");
                    const countLabel = memberCount === 1 ? t("1 位成员") : t("{0} 位成员", memberCount);
                    return {
                      value: group.id,
                      label: group.name,
                      detail: [defaultNote, countLabel].filter(Boolean).join(" · "),
                      icon: <GroupBadge emoji={group.emoji} />,
                      section: t("小组"),
                      disabled: !canUseWorkspace(group),
                    };
                  }),
                  ...agents.map((agent) => {
                    const roleDetail = agent.title || runtimeLabel[agent.runtime];
                    const defaultNote = projectTodo && project.defaultAgentId === agent.id ? t("项目默认") : "";
                    return {
                      value: `agent:${agent.id}`,
                      label: agent.name,
                      detail: [defaultNote, roleDetail].filter(Boolean).join(" · "),
                      icon: <AgentBadge name={agent.name} color={agent.color} />,
                      section: t("单个 Agent"),
                    };
                  }),
                  ...(!command && mode === "capture"
                    ? [{ value: "chat", label: t("只开个会话"), icon: <ChatOnlyIcon />, dividerBefore: true }]
                    : []),
                ]}
                onChange={(groupChoice) => store.edit({ groupChoice: groupChoice === "automatic" ? null : groupChoice })}
              />
            </div> : null}
            {invalidProject ? (
              <p className="capture-error" role="alert">{t("当前项目已不可用，请返回后选择其他项目。")}</p>
            ) : invalidWorkspace ? (
              <div className="capture-error">
                <p role="alert">{t("当前工作区不可用，请选择其他工作区。")}</p>
                {workspaceChoice ? <button type="button" className="ghost-button" disabled={locked}
                  onClick={() => changeWorkspace(null)}>{t("恢复默认执行目录")}</button> : null}
              </div>
            ) : invalidGroup ? (
              <p className="capture-error" role="alert">{t(!targetGroup
                ? "上次选择的小组已不可用，请重新选择。"
                : "当前小组无法使用这个工作区，请更换小组或工作区。")}</p>
            ) : invalidAgent ? (
              <p className="capture-error" role="alert">{t("上次选择的 Agent 已不可用，请重新选择。")}</p>
            ) : needsGroup ? (
              <p className="capture-error" role="alert">{t(noEligibleGroups
                ? "没有可在当前目录开工的小组，请更换执行目录或添加小组。"
                : "选择小组后才能创建并开始。")}</p>
            ) : missingProjectDirectory && workspaceChoice === null ? (
              <p className="capture-error" role="status">{t("项目默认目录已不可用，当前使用临时工作区。")}</p>
            ) : null}
          </div>
          {isGitWorkspace && workspace ? (
            <CheckoutModeField
              workspace={workspace}
              mode={effectiveCheckoutMode}
              baseBranch={effectiveBaseBranch}
              disabled={locked}
              online={online}
              idPrefix={manualTodo ? "todo-create" : "capture"}
              onChange={({ mode: nextMode, baseBranch: nextBase }) =>
                store.edit({ checkoutMode: nextMode, baseBranch: nextBase })
              }
            />
          ) : null}
          {todoFields ? (
            <>
              {manualTodo ? (
                <div className="capture-options">
                  <button
                    type="button"
                    className="capture-options-toggle"
                    aria-expanded={showTodoOptions}
                    aria-controls={optionsId}
                    aria-labelledby={`${optionsId}-label`}
                    aria-describedby={optionsSummary ? `${optionsId}-summary` : undefined}
                    onClick={() => setShowTodoOptions((open) => !open)}
                  >
                    <span id={`${optionsId}-label`}>{t("更多选项")}</span>
                    {optionsSummary ? (
                      <span className="capture-options-summary" id={`${optionsId}-summary`} title={optionsSummary}>
                        {optionsSummary}
                      </span>
                    ) : null}
                  </button>
                  <div className="capture-options-fields" id={optionsId} hidden={!showTodoOptions}>
                    {criteria}
                    <div className="capture-dates">
                      <div className="capture-due">
                        <div className="field-label" id={`${dateId}-priority`}>{t("优先级")}</div>
                        <ChoiceSelect
                          aria-labelledby={`${dateId}-priority`}
                          value={draft.priority ?? "medium"}
                          disabled={locked}
                          options={(["low", "medium", "high", "urgent"] as Priority[]).map((value) => ({
                            value,
                            label: t(priorityLabel[value]),
                          }))}
                          onChange={(priority) => store.edit({ priority })}
                        />
                      </div>
                      <div className="capture-due">
                        <div className="field-label" id={`${dateId}-quadrant`}>{t("象限")}</div>
                        <ChoiceSelect
                          aria-labelledby={`${dateId}-quadrant`}
                          value={draft.quadrant ?? "not_urgent_important"}
                          disabled={locked}
                          options={(["urgent_important", "not_urgent_important", "urgent_not_important", "not_urgent_not_important"] as Quadrant[]).map((value) => ({
                            value,
                            label: t(quadrantLabel[value]),
                          }))}
                          onChange={(quadrant) => store.edit({ quadrant })}
                        />
                      </div>
                      <div className="capture-due capture-tags">
                        <label htmlFor={`${dateId}-tags`} className="field-label">{t("标签（逗号分隔，可选）")}</label>
                        <input
                          id={`${dateId}-tags`}
                          className="text-input"
                          value={draft.tagsText}
                          disabled={locked}
                          onChange={(event) => store.edit({ tagsText: event.currentTarget.value })}
                          placeholder={t("例如：前端, 紧急修复")}
                        />
                      </div>
                    </div>
                    {schedule}
                  </div>
                </div>
              ) : schedule}
              {invalidDates ? <p id={`${dateId}-error`} className="capture-error" role="alert">{invalidDates}</p> : null}
              {!manualTodo ? criteria : null}
            </>
          ) : null}
        </div>
        {awaitingRetry && !busy ? (
          <div className="capture-confirmation">
            <p role="alert">{t(draft.todoSaved
              ? "Todo 已创建，开工结果未确认。重试会沿用同一次提交。"
              : "提交未确认。可重试同一次提交，也可核对结果后编辑草稿。")}</p>
            <div>
              <button type="button" className="primary-button" disabled={!online} onClick={() => void submit()}>
                {t("重试提交")}
              </button>
              {!draft.todoSaved ? <button type="button" className="ghost-button" onClick={() => {
                store.edit({ editingPending: true });
                textarea.current?.focus();
              }}>{t("核对后编辑草稿")}</button> : null}
              <button type="button" className="ghost-button" onClick={() => {
                store.clear();
                textarea.current?.focus();
              }}>{t("清空草稿")}</button>
            </div>
          </div>
        ) : null}
        {draft.unconfirmed && !busy ? (
          <div className="capture-confirmation">
            <p role="alert">{draft.sharedReview
              ? t("请先在「{0} / {1}」核对是否已保存。", draft.sharedReview.spaceName, draft.sharedReview.projectName)
              : t("未能确认是否已提交。请先检查是否已保存，再决定是否重试。")}</p>
            <div>
              <button type="button" className="ghost-button" onClick={() => {
                const previous = draft.sharedReview;
                store.edit({ unconfirmed: false, sharedReview: null });
                if (previous) {
                  setSharedSelection(previous);
                  setSharing(true);
                } else textarea.current?.focus();
              }}>{t("确认未保存，允许重试")}</button>
              <button type="button" className="ghost-button" onClick={() => {
                store.clear();
                textarea.current?.focus();
              }}>{t("清空草稿")}</button>
            </div>
          </div>
        ) : null}
      </div>
      <div className="capture-footer">
        {manualTodo ? (
          <button type="button" className="ghost-button" disabled={busy} onClick={close}>{t("取消")}</button>
        ) : (
          <button type="button" className="ghost-button" disabled={busy} onClick={() => openSessions()}>
            {t("独立会话")}
          </button>
        )}
        {!online ? <span role="status">{t("连接恢复后可用")}</span> : null}
        <div className="capture-actions">
          {!manualTodo && projects && (standalone ? window.agenta?.openSharedTodo : onOpenSharedTodo) ? (
            <button type="button" className="ghost-button" disabled={locked || !!draft.pending}
              onClick={() => switchCapture(true)}>{t("选择共享项目")}</button>
          ) : null}
          {!command && !chat && canRequestStart ? (
            <button type="button" className="ghost-button" disabled={!canSubmit || routing} onClick={() => void submit(true)}>
              {routing ? t("正在匹配小组…") : t("创建并开始")}
            </button>
          ) : null}
          <button type="button" className="primary-button" disabled={!canSubmit || routing} onClick={() => void submit(false)}>
            {operation === "submit" ? t("创建中…") : routing && startCommand ? t("正在匹配小组…") : primaryLabel}
          </button>
        </div>
      </div>
    </div>
    {creatingTarget === "group" ? (
      <GroupFormModal
        onClose={() => setCreatingTarget(null)}
        onSaved={async (group) => {
          await refresh();
          setCreatingTarget(null);
          store.edit({ groupChoice: group.id });
          toast(t("小组已创建"), "success");
        }}
      />
    ) : creatingTarget === "agent" ? (
      <AgentFormModal
        onClose={() => setCreatingTarget(null)}
        onSaved={async (agent) => {
          await refresh();
          setCreatingTarget(null);
          store.edit({ groupChoice: `agent:${agent.id}` });
          toast(t("Agent 已创建"), "success");
        }}
      />
    ) : null}
  </>
  );
}
