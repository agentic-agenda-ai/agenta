import { t } from "../lib/i18n";
import { useEffect, useMemo, useRef, useState } from "react";
import type { Session, Todo, TriageSuggestion, Workspace } from "../protocol";
import { useApp } from "../state";
import { dueLabel, quadrantLabel } from "../lib/format";
import { interfaceLanguage } from "../lib/preferences";
import { summarizeTodoTitle } from "../lib/todos";
import { ChoiceSelect } from "./ChoiceControls";

function stripPrefix(text: string): string {
  return text
    .replace(/^帮我做[：:\s]*/, "")
    .replace(/^记一下[：:\s]*/, "")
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
  const [text, setText] = useState("");
  const [doneWhen, setDoneWhen] = useState("");
  const [doneWhenEdited, setDoneWhenEdited] = useState(false);
  const [workspaceChoice, setWorkspaceChoice] = useState<string | null>(initialWorkspaceId || null);
  const [groupChoice, setGroupChoice] = useState(initialGroupId);
  const [triage, setTriage] = useState<{ text: string; workspaceId: string; suggestion: TriageSuggestion } | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const textarea = useRef<HTMLTextAreaElement | null>(null);

  const manualTodo = mode === "todo";
  const locale = interfaceLanguage();
  const strippedText = stripPrefix(text.trim());
  const todoContent = strippedText || text.trim();
  const title = summarizeTodoTitle(todoContent);
  const isNote = /^记一下/.test(text.trim());
  const workspaceId = workspaceChoice ??
    (manualTodo ? "" : workspaces.find((entry) => entry.name.trim() && text.includes(entry.name))?.id ?? "");
  const workspace = workspaces.find((entry) => entry.id === workspaceId);
  const defaultDirectory = workspaces.find((entry) => entry.id === bootstrap?.settings.defaultWorkspaceId);
  const allowsWorkspace = (group: (typeof groups)[number], id: string) =>
    group.allowedWorkspaceIds.length === 0 || group.allowedWorkspaceIds.includes(id);
  const canUseWorkspace = (group: (typeof groups)[number]) =>
    !workspaceId || allowsWorkspace(group, workspaceId);
  const eligible = (id?: string | null) => groups.find((group) => group.id === id && canUseWorkspace(group))?.id;
  const suggestion = triage?.text === text && triage.workspaceId === workspaceId ? triage.suggestion : undefined;
  const suggestedGroupId = isNote ? null : eligible(workspace?.defaultGroupId) ??
    (manualTodo ? undefined : eligible(suggestion?.groupId)) ?? eligible(bootstrap?.settings.defaultGroupId);
  const wantsChat = mode === "capture" && /^只开个会话/.test(text.trim());
  const target = groupChoice ?? (wantsChat ? "chat" : suggestedGroupId ?? "");
  const chat = target === "chat";
  const groupId = chat || !target ? null : target;
  const targetGroup = groups.find((group) => group.id === groupId);
  const useDefaultDirectory = defaultDirectory && (!targetGroup || allowsWorkspace(targetGroup, defaultDirectory.id));
  const invalidGroup = !!groupId && (!targetGroup || !canUseWorkspace(targetGroup));
  const canCreate = !invalidGroup && (chat || !!title) && !submitting;
  const canStart = !!groupId && !isNote;
  const due = useMemo(() => parseDue(text), [text]);

  useEffect(() => {
    textarea.current?.focus();
    const off = window.agenta?.onCaptureFocus?.(() => {
      textarea.current?.focus();
      textarea.current?.select();
    });
    return () => off?.();
  }, []);

  useEffect(() => {
    if (!doneWhenEdited) setDoneWhen(title ? draftDoneWhen(todoContent, title) : "");
  }, [todoContent, title, doneWhenEdited, locale]);

  useEffect(() => {
    if (text.trim().length < 2 || chat) return;
    let cancelled = false;
    const handle = window.setTimeout(async () => {
      try {
        const result = await rpc<TriageSuggestion>("router.suggest", { text, workspaceId: workspaceId || null });
        if (!cancelled) setTriage({ text, workspaceId, suggestion: result });
      } catch {
        // RPC failures are shown by useApp.
      }
    }, 250);
    return () => {
      cancelled = true;
      window.clearTimeout(handle);
    };
  }, [text, rpc, chat, workspaceId]);

  function close() {
    if (standalone) window.agenta?.closeCapture();
    onClose?.();
  }

  function resetDraft() {
    setText("");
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

  async function create(start: boolean) {
    if (!canCreate) return;
    setSubmitting(true);
    try {
      if (chat) {
        const session = await rpc<Session>("session.create", {
          title: strippedText || t("新会话"),
          workspaceId: workspaceId || null,
          initialPrompt: strippedText || null,
        });
        resetDraft();
        openSessions(session.id);
        return;
      }
      const todo = await rpc<Todo>("todo.create", {
        title,
        description: text.trim(),
        doneWhen: doneWhen.trim() || null,
        status: canStart ? "ready" : "unscheduled",
        priority: suggestion?.priority ?? "medium",
        quadrant: suggestion?.quadrant ?? "not_urgent_important",
        dueAt: due,
        groupId,
        assigneeAgentId: null,
        workspaceIds: workspaceId ? [workspaceId] : [],
        source: {
          kind: mode === "todo" ? "manual" : "capture",
          label: mode === "todo" ? "手动" : "快速录入",
          url: null,
          externalId: null,
          detail: null,
        },
        tags: null,
        parentId: null,
      });
      if (start && canStart) {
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

  function onKeyDown(event: React.KeyboardEvent<HTMLTextAreaElement>) {
    if (event.nativeEvent.isComposing) return;
    if (event.key === "Escape") {
      event.preventDefault();
      close();
      return;
    }
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      void create(event.metaKey || event.ctrlKey);
    }
  }

  return (
    <div className={manualTodo ? "capture-panel todo-create" : "capture-panel"}>
      {manualTodo ? <h2 id="todo-create-title">{t("新建 Todo")}</h2> : null}
      <div className="capture-input">
        {!manualTodo ? <span className="plus" aria-hidden="true">＋</span> : null}
        <textarea
          ref={textarea}
          value={text}
          disabled={submitting}
          onChange={(event) => setText(event.target.value)}
          onKeyDown={onKeyDown}
          aria-label={chat ? t("第一条消息") : t("Todo 内容")}
          placeholder={mode === "todo" ? t("想完成什么？") : t("帮我做 X / 记一下 X / 只开个会话…")}
          rows={2}
        />
      </div>
      <div className="capture-body">
        <div className="capture-context">
          <div>
            <label htmlFor="capture-workspace" className="field-label">{t("工作区")}</label>
            <ChoiceSelect
              id="capture-workspace"
              value={workspaceId}
              disabled={submitting}
              options={[
                { value: "", label: useDefaultDirectory ? t("默认工作目录 · {0}", defaultDirectory.name) : t("临时目录") },
                ...workspaces.map((entry) => ({ value: entry.id, label: entry.name })),
              ]}
              onChange={setWorkspaceChoice}
            />
          </div>
          <div>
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
                ...(mode === "capture" ? [{ value: "chat", label: t("只开个会话") }] : []),
              ]}
              onChange={setGroupChoice}
            />
          </div>
          {window.agenta?.pickDirectory ? (
            <button className="ghost-button" disabled={submitting} onClick={() => void addWorkspace()}>
              {t("＋ 添加工作区")}
            </button>
          ) : null}
          {invalidGroup ? (
            <p className="capture-error" role="alert">{t("当前小组无法使用这个工作区，请更换小组或工作区。")}</p>
          ) : null}
        </div>
        {!chat ? (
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
          {!chat && canStart ? (
            <button className="ghost-button" disabled={!canCreate} onClick={() => void create(manualTodo)}>
              {manualTodo ? t("创建并开始") : t("只创建")}
            </button>
          ) : null}
          <button className="primary-button" disabled={!canCreate} onClick={() => void create(!manualTodo)}>
            {submitting ? t("创建中…") : manualTodo ? t("创建 Todo") : chat ? t("开始对话") : canStart ? t("创建并开始") : t("只创建")}
          </button>
        </div>
      </div>
    </div>
  );
}
