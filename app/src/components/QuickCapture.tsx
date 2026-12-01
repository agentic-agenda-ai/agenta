import { useEffect, useMemo, useRef, useState } from "react";
import type { Group, Todo, TriageSuggestion } from "../protocol";
import { useApp } from "../state";
import { dueLabel, quadrantLabel } from "../lib/format";

type Target = "self" | "chat" | string;

function stripPrefix(text: string): string {
  return text
    .replace(/^帮我做[：:\s]*/, "")
    .replace(/^记一下[：:\s]*/, "")
    .replace(/^帮我[：:\s]*/, "")
    .trim();
}

function draftDoneWhen(title: string): string {
  if (/周报|报告|文档|总结/.test(title)) {
    return "产出一份可分享的文档，包含结论、关键数据和下一步；发到约定的地方。";
  }
  if (/修复|bug|错误|故障|429|5xx/.test(title)) {
    return "问题能稳定复现，根因清楚，修复已合入，回归测试通过。";
  }
  if (/压测|性能|优化|tpot|吞吐|延迟|冷启动/.test(title)) {
    return "给出优化前后的基线对比数据，说明是否达到目标，并记录复现命令。";
  }
  if (/调研|看看|评估|方案/.test(title)) {
    return "给出 2-3 个可选方案、各自代价和推荐结论；先只读分析，不改线上。";
  }
  return `完成「${title}」，并给出可验证的结果。`;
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
  onClose,
  onCreated,
}: {
  standalone?: boolean;
  onClose?: () => void;
  onCreated?: (todo: Todo) => void;
}) {
  const { bootstrap, rpc, toast } = useApp();
  const groups = bootstrap?.groups ?? [];
  const workspaces = bootstrap?.workspaces ?? [];
  const defaultGroupId = bootstrap?.settings.defaultGroupId ?? null;
  const defaultWorkspaceId = bootstrap?.settings.defaultWorkspaceId ?? null;
  const [text, setText] = useState("");
  const [doneWhen, setDoneWhen] = useState("");
  const [doneWhenEdited, setDoneWhenEdited] = useState(false);
  const [target, setTarget] = useState<Target>(defaultGroupId ?? "self");
  const [targetEdited, setTargetEdited] = useState(false);
  const [workspaceId, setWorkspaceId] = useState(defaultWorkspaceId ?? "");
  const [workspaceEdited, setWorkspaceEdited] = useState(false);
  const [suggestion, setSuggestion] = useState<TriageSuggestion | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const textarea = useRef<HTMLTextAreaElement | null>(null);

  const title = useMemo(() => stripPrefix(text) || text.trim(), [text]);
  const isNote = /^记一下/.test(text.trim());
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
    if (!targetEdited && defaultGroupId) {
      setTarget(defaultGroupId);
    }
  }, [defaultGroupId, targetEdited]);

  useEffect(() => {
    if (!doneWhenEdited && title) {
      setDoneWhen(draftDoneWhen(title));
    }
  }, [title, doneWhenEdited]);

  useEffect(() => {
    if (workspaceEdited) return;
    const matched = workspaces.find(
      (workspace) => workspace.name.trim() && text.includes(workspace.name),
    );
    setWorkspaceId(matched?.id ?? defaultWorkspaceId ?? "");
  }, [text, workspaces, defaultWorkspaceId, workspaceEdited]);

  useEffect(() => {
    if (text.trim().length < 2) {
      setSuggestion(null);
      return;
    }
    const handle = window.setTimeout(async () => {
      try {
        const result = await rpc<TriageSuggestion>("router.suggest", { text });
        setSuggestion(result);
        if (result.groupId && target === defaultGroupId) {
          setTarget(result.groupId);
        }
      } catch {
        // router.suggest is best-effort
      }
    }, 350);
    return () => window.clearTimeout(handle);
  }, [text, rpc]);

  function close() {
    if (standalone) window.agenta?.closeCapture();
    onClose?.();
  }

  async function create(start: boolean) {
    if (!title || submitting) return;
    setSubmitting(true);
    try {
      if (target === "chat") {
        await rpc("session.create", {
          title,
          groupId: defaultGroupId,
          workspaceId: workspaceId || null,
        });
        toast("会话已创建", "success");
        close();
        return;
      }
      const groupId = target === "self" || isNote ? null : target;
      const todo = await rpc<Todo>("todo.create", {
        title,
        description: text.trim(),
        doneWhen: doneWhen.trim() || null,
        status: isNote || target === "self" ? "unscheduled" : "ready",
        priority: suggestion?.priority ?? "medium",
        quadrant: suggestion?.quadrant ?? "not_urgent_important",
        dueAt: due,
        groupId,
        assigneeAgentId: null,
        workspaceIds: workspaceId ? [workspaceId] : null,
        source: {
          kind: "capture",
          label: "快速录入",
          url: null,
          externalId: null,
          detail: null,
        },
        tags: null,
        parentId: null,
      });
      onCreated?.(todo);
      if (standalone) window.agenta?.notifyCreated(todo.id);
      if (start && !isNote && target !== "self") {
        await rpc("session.create", { todoId: todo.id });
      }
      toast(start ? "已创建并开始" : "已记下", "success");
      window.agenta?.focusMain();
      close();
    } catch {
      // errors are surfaced by the rpc wrapper
    } finally {
      setSubmitting(false);
    }
  }

  function onKeyDown(event: React.KeyboardEvent<HTMLTextAreaElement>) {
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

  const groupOptions: Group[] = groups;

  return (
    <div className="capture-panel">
      <div className="capture-input">
        <span className="plus">＋</span>
        <textarea
          ref={textarea}
          value={text}
          onChange={(event) => setText(event.target.value)}
          onKeyDown={onKeyDown}
          placeholder="说点什么：帮我做 X / 记一下 X / 只开个会话…"
          rows={2}
        />
      </div>
      <div className="capture-body">
        <div className="capture-fields">
          <div className="capture-field ai">
            <b>交给</b>
            {target === "self"
              ? "我自己"
              : target === "chat"
                ? "只开会话"
                : groupOptions.find((group) => group.id === target)?.name ?? "默认组"}
          </div>
          <div className="capture-field ai">
            <b>优先级</b>
            {suggestion?.priority === "high"
              ? "高"
              : suggestion?.priority === "urgent"
                ? "紧急"
                : "中"}
          </div>
          <div className="capture-field ai">
            <b>象限</b>
            {quadrantLabel[suggestion?.quadrant ?? "not_urgent_important"]}
          </div>
          <div className="capture-field">
            <b>截止</b>
            {due ? dueLabel(due) : "未设置"}
          </div>
          <div className="capture-field">
            <b>仓库</b>
            <select
              className="capture-select"
              value={workspaceId}
              onChange={(event) => {
                setWorkspaceId(event.target.value);
                setWorkspaceEdited(true);
              }}
            >
              <option value="">临时目录</option>
              {workspaces.map((workspace) => (
                <option key={workspace.id} value={workspace.id}>
                  {workspace.name}
                </option>
              ))}
            </select>
          </div>
          <div className="capture-field">
            <b>机器</b>
            本机（自动）
          </div>
        </div>

        <div>
          <div className="field-label" style={{ marginBottom: 4 }}>
            完成标准（可以直接改）
          </div>
          <textarea
            className="textarea"
            style={{ minHeight: 54 }}
            value={doneWhen}
            onChange={(event) => {
              setDoneWhen(event.target.value);
              setDoneWhenEdited(true);
            }}
            placeholder="怎样算做完？"
          />
        </div>

        <div>
          <div className="field-label" style={{ marginBottom: 6 }}>
            交给谁
          </div>
          <div className="capture-options">
            <button
              className={`capture-option${target === "self" ? " active" : ""}`}
              onClick={() => {
                setTargetEdited(true);
                setTarget("self");
              }}
            >
              <div className="title">🙋 我自己</div>
              <div className="desc">只记下来，不派活</div>
            </button>
            {groupOptions.map((group) => (
              <button
                key={group.id}
                className={`capture-option${target === group.id ? " active" : ""}`}
                onClick={() => {
                  setTargetEdited(true);
                  setTarget(group.id);
                }}
              >
                <div className="title">
                  {group.emoji} {group.name}
                </div>
                <div className="desc">
                  {group.id === suggestion?.groupId ? "推荐 · " : ""}
                  组长判断要不要拆
                </div>
              </button>
            ))}
            <button
              className={`capture-option${target === "chat" ? " active" : ""}`}
              onClick={() => {
                setTargetEdited(true);
                setTarget("chat");
              }}
            >
              <div className="title">💬 只开个会话</div>
              <div className="desc">先聊聊，不建 Todo</div>
            </button>
          </div>
        </div>
      </div>
      <div className="capture-footer">
        <span className="kbd">⇥</span> 切换字段
        <span className="kbd">⌘↩</span> 创建并开始
        <span className="kbd">↩</span> 只创建
        <button
          className="primary-button"
          disabled={!title || submitting}
          onClick={() => void create(true)}
        >
          {submitting
            ? "创建中…"
            : target === "chat"
              ? "创建会话"
              : isNote
                ? "记下来"
                : "创建并开始"}
        </button>
      </div>
    </div>
  );
}
