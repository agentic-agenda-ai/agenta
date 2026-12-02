import { t } from "../lib/i18n";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import type { CaptureInboxParams, Session, Todo, TriageSuggestion, Workspace } from "../protocol";
import { useApp } from "../state";
import { dueLabel, quadrantLabel } from "../lib/format";
import { matchInputCommand, suggestInputCommands } from "../lib/inputCommands";
import { interfaceLanguage } from "../lib/preferences";
import { summarizeTodoTitle, temporaryWorkspaceId } from "../lib/todos";
import { ChoiceSelect } from "./ChoiceControls";

function stripPrefix(text: string): string {
  return text
    .replace(/^只开个会话[：:\s]*/, "")
    .replace(/^帮我[：:\s]*/, "")
    .trim();
}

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

function parseDue(text: string): string | null {
  const now = new Date();
  const at = (date: Date) => {
    date.setHours(18, 0, 0, 0);
    return date.toISOString();
  };
  if (text.includes("今天")) return at(now);
  if (text.includes("明天")) {
    const date = new Date(now);
    date.setDate(date.getDate() + 1);
    return at(date);
  }
  const weekdays = ["日", "一", "二", "三", "四", "五", "六"];
  const match = text.match(/(?:周|星期)([一二三四五六日天])/);
  if (match) {
    const target = weekdays.indexOf(match[1] === "天" ? "日" : match[1]);
    if (target >= 0) {
      const date = new Date(now);
      const delta = (target - date.getDay() + 7) % 7 || 7;
      date.setDate(date.getDate() + delta);
      return at(date);
    }
  }
  return null;
}

export function QuickCapture({
  standalone = false,
  mode = "capture",
  workspaceId: initialWorkspaceId = "",
  groupId: initialGroupId,
  onClose,
  onCreated,
  onOpenSessions,
}: {
  standalone?: boolean;
  mode?: "todo" | "capture";
  workspaceId?: string;
  groupId?: string;
  onClose?: () => void;
  onCreated?: (todo: Todo) => void;
  onOpenSessions?: (sessionId?: string) => void;
}) {
  const { bootstrap, rpc, refresh, toast } = useApp();
  const groups = bootstrap?.groups ?? [];
  const workspaces = bootstrap?.workspaces ?? [];
  const commands = bootstrap?.settings.inputCommands ?? [];
  const [text, setText] = useState("");
  const [doneWhen, setDoneWhen] = useState("");
  const [doneWhenEdited, setDoneWhenEdited] = useState(false);
  const [workspaceChoice, setWorkspaceChoice] = useState<string | null>(initialWorkspaceId || null);
  const [groupChoice, setGroupChoice] = useState(initialGroupId);
  const [triage, setTriage] = useState<{ text: string; workspaceId: string | null; suggestion: TriageSuggestion } | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [showCommands, setShowCommands] = useState(false);
  const [activeCommand, setActiveCommand] = useState(0);
  const commandMenuId = useId();
  const textarea = useRef<HTMLTextAreaElement | null>(null);

  const manualTodo = mode === "todo";
  const locale = interfaceLanguage();
  const trimmedText = text.trim();
  const command = matchInputCommand(text, commands);
  const commandLabels = {
    todo: t("只创建"),
    inbox: t("放入收件箱"),
    start: t("创建并开始"),
  };
  const commandOptions = showCommands && !submitting ? suggestInputCommands(text, commands) : [];
  const activeCommandIndex = Math.min(activeCommand, commandOptions.length - 1);
  const activeCommandId = activeCommandIndex >= 0 ? `${commandMenuId}-${activeCommandIndex}` : undefined;
  const strippedText = stripPrefix(trimmedText);
  const todoContent = command?.content ?? (strippedText || trimmedText);
  const triageText = command?.content ?? text;
  const title = summarizeTodoTitle(todoContent);
  const saveOnly = command?.action === "todo";
  const sendToInbox = command?.action === "inbox";
  const allowsWorkspace = (group: (typeof groups)[number], id: string) =>
    group.allowedWorkspaceIds.length === 0 || group.allowedWorkspaceIds.includes(id);
  const chosenGroup = command && groupChoice === "chat" ? undefined : groupChoice;
  const chosenGroupInfo = groups.find((group) => group.id === chosenGroup);
  const inferredWorkspace = !manualTodo && !sendToInbox
    ? workspaces.find((entry) => entry.name.trim() && triageText.includes(entry.name))
    : undefined;
  const defaultDirectory = workspaces.find((entry) => entry.id === bootstrap?.settings.defaultWorkspaceId);
  const inheritedWorkspace = !sendToInbox && defaultDirectory &&
    (!chosenGroupInfo || allowsWorkspace(chosenGroupInfo, defaultDirectory.id)) ? defaultDirectory : undefined;
  const selectedWorkspaceId = workspaceChoice ?? inferredWorkspace?.id ?? inheritedWorkspace?.id ?? temporaryWorkspaceId;
  const temporaryWorkspace = selectedWorkspaceId === temporaryWorkspaceId;
  const workspaceId = temporaryWorkspace ? null : selectedWorkspaceId;
  const workspace = workspaces.find((entry) => entry.id === workspaceId);
  const canUseWorkspace = (group: (typeof groups)[number]) =>
    !workspaceId || allowsWorkspace(group, workspaceId);
  const eligible = (id?: string | null) => groups.find((group) => group.id === id && canUseWorkspace(group))?.id;
  const suggestion = triage?.text === triageText && triage.workspaceId === workspaceId ? triage.suggestion : undefined;
  const suggestedGroupId = (manualTodo || saveOnly ? undefined : eligible(suggestion?.groupId)) ??
    eligible(workspace?.defaultGroupId) ?? eligible(bootstrap?.settings.defaultGroupId);
  const wantsChat = !command && mode === "capture" && /^只开个会话/.test(trimmedText);
  const target = chosenGroup ?? (wantsChat ? "chat" : suggestedGroupId ?? "");
  const chat = target === "chat";
  const groupId = chat || !target ? null : target;
  const targetGroup = groups.find((group) => group.id === groupId);
  const invalidGroup = !sendToInbox && !!groupId && (!targetGroup || !canUseWorkspace(targetGroup));
  const choosingCommand = commandOptions.length > 0 || (commands.length > 0 && trimmedText === "/");
  const canSubmit = !invalidGroup && !choosingCommand && (sendToInbox ? !!todoContent : chat || !!title) && !submitting;
  const canStart = !!groupId && !saveOnly;
  const due = useMemo(() => parseDue(triageText), [triageText]);
  const primaryLabel = command ? commandLabels[command.action]
    : manualTodo ? t("创建 Todo") : chat ? t("开始对话") : canStart ? t("创建并开始") : t("只创建");

  useEffect(() => {
    textarea.current?.focus();
    const off = window.agenta?.onCaptureFocus?.(() => {
      textarea.current?.focus();
      textarea.current?.select();
    });
    return () => off?.();
  }, []);

  useEffect(() => {
    if (activeCommandId) document.getElementById(activeCommandId)?.scrollIntoView({ block: "nearest" });
  }, [activeCommandId, text]);

  useEffect(() => {
    if (!doneWhenEdited) setDoneWhen(title ? draftDoneWhen(todoContent, title) : "");
  }, [todoContent, title, doneWhenEdited, locale]);

  useEffect(() => {
    if (triageText.trim().length < 2 || chat || sendToInbox) return;
    let cancelled = false;
    const handle = window.setTimeout(async () => {
      try {
        const result = await rpc<TriageSuggestion>("router.suggest", { text: triageText, workspaceId });
        if (!cancelled) setTriage({ text: triageText, workspaceId, suggestion: result });
      } catch {
        // RPC failures are shown by useApp.
      }
    }, 250);
    return () => {
      cancelled = true;
      window.clearTimeout(handle);
    };
  }, [triageText, rpc, chat, sendToInbox, workspaceId]);

  function close() {
    if (standalone) window.agenta?.closeCapture();
    onClose?.();
  }

  function resetDraft() {
    setText("");
    setShowCommands(false);
    setDoneWhenEdited(false);
    setWorkspaceChoice(initialWorkspaceId || null);
    setGroupChoice(initialGroupId);
    setTriage(null);
  }

  function openSessions(sessionId?: string) {
    if (standalone) window.agenta?.openStandaloneSessions(sessionId);
    else onOpenSessions?.(sessionId);
    close();
  }

  async function addWorkspace() {
    setSubmitting(true);
    try {
      const path = await window.agenta?.pickDirectory();
      if (!path) return;
      const added = await rpc<Workspace>("workspace.add", { path, name: null });
      await refresh();
      setWorkspaceChoice(added.id);
    } catch {
      // RPC failures are shown by useApp.
    } finally {
      setSubmitting(false);
    }
  }

  async function submit(start: boolean) {
    if (!canSubmit) return;
    setSubmitting(true);
    try {
      const kind = manualTodo ? "manual" : "capture";
      if (sendToInbox) {
        const params: CaptureInboxParams = { text: todoContent, workspaceId, kind };
        await rpc("inbox.capture", params);
        toast(t("已放入收件箱"), "success");
        resetDraft();
        close();
        return;
      }
      if (chat) {
        const session = await rpc<Session>("session.create", {
          title: strippedText || t("新会话"),
          workspaceId,
          temporaryWorkspace,
          initialPrompt: strippedText || null,
        });
        resetDraft();
        openSessions(session.id);
        return;
      }
      const todo = await rpc<Todo>("todo.create", {
        title,
        description: command?.content ?? trimmedText,
        doneWhen: doneWhen.trim() || null,
        status: groupId ? "ready" : "unscheduled",
        priority: suggestion?.priority ?? "medium",
        quadrant: suggestion?.quadrant ?? "not_urgent_important",
        dueAt: due,
        groupId,
        assigneeAgentId: null,
        workspaceIds: workspaceId ? [workspaceId] : [],
        temporaryWorkspace,
        source: {
          kind,
          label: manualTodo ? "手动" : "快速录入",
          url: null,
          externalId: null,
          detail: null,
        },
        tags: null,
        parentId: null,
      });
      if (command ? command.action === "start" : start && canStart) {
        try {
          await rpc("session.create", { todoId: todo.id });
          toast(t("已创建并开始"), "success");
        } catch {
          toast(t("Todo 已创建，可在详情里重试启动"), "info");
        }
      } else {
        toast(t("Todo 已创建"), "success");
      }
      resetDraft();
      onCreated?.(todo);
      if (standalone) window.agenta?.notifyCreated(todo.id);
      close();
    } catch {
      // RPC failures are shown by useApp.
    } finally {
      setSubmitting(false);
    }
  }

  function selectCommand(prefix: string) {
    textarea.current?.focus();
    setText(`${prefix} `);
    setShowCommands(false);
  }

  function onKeyDown(event: React.KeyboardEvent<HTMLTextAreaElement>) {
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) {
      if (event.key === "Escape") event.stopPropagation();
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      if (commandOptions.length) {
        setShowCommands(false);
      } else if (!event.repeat) {
        close();
      }
      return;
    }
    if (commandOptions.length && !event.shiftKey) {
      if (event.key === "Enter" || event.key === "Tab") {
        event.preventDefault();
        if (!event.repeat) selectCommand(commandOptions[activeCommandIndex].prefix);
        return;
      }
      if (!event.metaKey && !event.ctrlKey && !event.altKey && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
        event.preventDefault();
        const step = event.key === "ArrowDown" ? 1 : -1;
        setActiveCommand((activeCommandIndex + step + commandOptions.length) % commandOptions.length);
        return;
      }
    }
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      if (!event.repeat) void submit(event.metaKey || event.ctrlKey);
    }
  }

  return (
    <div className={manualTodo ? "capture-panel todo-create" : "capture-panel"}>
      {manualTodo ? <h2 id="todo-create-title">{t("新建 Todo")}</h2> : null}
      <div className="capture-input">
        {!manualTodo ? <span className="plus" aria-hidden="true">＋</span> : null}
        <div className="capture-command-field">
          <textarea
            ref={textarea}
            value={text}
            disabled={submitting}
            onChange={(event) => {
              setText(event.target.value);
              setActiveCommand(0);
              setShowCommands(true);
            }}
            onFocus={() => setShowCommands(true)}
            onBlur={() => setShowCommands(false)}
            onKeyDown={onKeyDown}
            aria-label={sendToInbox ? t("收件箱内容") : chat ? t("第一条消息") : t("Todo 内容")}
            aria-autocomplete={commands.length ? "list" : undefined}
            aria-controls={activeCommandId ? commandMenuId : undefined}
            aria-activedescendant={activeCommandId}
            placeholder={commands.length ? t("输入任务，或键入 / 选择指令") : t("想完成什么？")}
            rows={2}
          />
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
        <div className={sendToInbox ? "capture-context capture-context-inbox" : "capture-context"}>
          <div>
            <label htmlFor="capture-workspace" className="field-label">{t("工作区")}</label>
            <ChoiceSelect
              id="capture-workspace"
              value={selectedWorkspaceId}
              disabled={submitting}
              options={[
                { value: temporaryWorkspaceId, label: t("临时工作区") },
                ...workspaces.map((entry) => ({
                  value: entry.id,
                  label: entry.id === defaultDirectory?.id ? t("默认工作区 · {0}", entry.name) : entry.name,
                })),
              ]}
              onChange={setWorkspaceChoice}
            />
          </div>
          {!sendToInbox ? <div>
            <label htmlFor="capture-target" className="field-label">{t("交给谁")}</label>
            <ChoiceSelect
              id="capture-target"
              value={target}
              disabled={submitting}
              options={[
                { value: "", label: t("未分配") },
                ...groups.map((group) => ({
                  value: group.id,
                  label: group.name + (workspace?.defaultGroupId === group.id ? t(" · 工作区默认") : ""),
                  disabled: !canUseWorkspace(group),
                })),
                ...(!command && mode === "capture" ? [{ value: "chat", label: t("只开个会话") }] : []),
              ]}
              onChange={setGroupChoice}
            />
          </div> : null}
          {window.agenta?.pickDirectory ? (
            <button className="ghost-button" disabled={submitting} onClick={() => void addWorkspace()}>
              {t("＋ 添加工作区")}
            </button>
          ) : null}
          {invalidGroup ? (
            <p className="capture-error" role="alert">{t("当前小组无法使用这个工作区，请更换小组或工作区。")}</p>
          ) : null}
        </div>
        {!chat && !sendToInbox ? (
          <>
            {!manualTodo ? <div className="capture-fields">
              <div className="capture-field ai">
                <b>{t("优先级")}</b>
                {suggestion?.priority === "high" ? t("高") : suggestion?.priority === "urgent" ? t("紧急") : t("中")}
              </div>
              <div className="capture-field ai">
                <b>{t("象限")}</b>
                {t(quadrantLabel[suggestion?.quadrant ?? "not_urgent_important"])}
              </div>
              <div className="capture-field">
                <b>{t("截止")}</b>
                {due ? dueLabel(due) : t("未设置")}
              </div>
            </div> : null}
            <label>
              <span className="field-label">{t("完成标准")}</span>
              <textarea
                className="textarea"
                style={{ minHeight: 54 }}
                disabled={submitting}
                value={doneWhen}
                onChange={(event) => {
                  setDoneWhen(event.target.value);
                  setDoneWhenEdited(true);
                }}
                placeholder={t("怎样算做完？")}
              />
            </label>
          </>
        ) : null}
      </div>
      <div className="capture-footer">
        {manualTodo ? (
          <button className="ghost-button" disabled={submitting} onClick={close}>{t("取消")}</button>
        ) : (
          <button className="ghost-button" disabled={submitting} onClick={() => openSessions()}>
            {t("独立会话")}
          </button>
        )}
        <div className="capture-actions">
          {!command && !chat && canStart ? (
            <button className="ghost-button" disabled={!canSubmit} onClick={() => void submit(manualTodo)}>
              {manualTodo ? t("创建并开始") : t("只创建")}
            </button>
          ) : null}
          <button className="primary-button" disabled={!canSubmit} onClick={() => void submit(!manualTodo)}>
            {submitting ? t("创建中…") : primaryLabel}
          </button>
        </div>
      </div>
    </div>
  );
}
