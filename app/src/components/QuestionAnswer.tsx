import { useEffect, useId, useRef, useState } from "react";
import { useConversationDraft } from "../lib/conversation-drafts";
import { t } from "../lib/i18n";
import { Button } from "./t3-ui/button";
import "./conversation-interaction.css";

export function QuestionAnswer({ id, promptId, waitUntil, disabled, errorMessage, onAnswer }: {
  id: string;
  promptId: string;
  waitUntil?: string | null;
  disabled?: boolean;
  errorMessage?: string;
  onAnswer: (answer: string) => Promise<boolean>;
}) {
  const { draft, setDraft, clearDraft, ready, error: draftError } = useConversationDraft(`todo-answer:${id}`);
  const answerId = useId();
  const lock = useRef(false);
  const [submission, setSubmission] = useState<"submitting" | "saved">();
  const [submissionError, setSubmissionError] = useState<string>();
  const [now, setNow] = useState(Date.now);
  const deadline = Date.parse(waitUntil ?? "");
  const waitingInTurn = deadline > now;
  const trimmed = draft.text.trim();
  const locked = Boolean(disabled || submission || !ready);
  const error = submissionError ? errorMessage || submissionError : draftError?.message;

  useEffect(() => {
    const current = Date.now();
    setNow(current);
    if (!(deadline > current)) return;
    const timer = window.setTimeout(() => setNow(Date.now()), deadline - current + 10);
    return () => window.clearTimeout(timer);
  }, [deadline]);

  async function submit() {
    if (locked || lock.current || !trimmed) return;
    lock.current = true;
    setSubmission("submitting");
    setSubmissionError(undefined);
    try {
      if (await onAnswer(trimmed)) {
        clearDraft(draft);
        setSubmission("saved");
        return;
      }
      setSubmissionError(t("无法提交回答"));
    } catch (cause) {
      setSubmissionError(cause instanceof Error ? t(cause.message) : t("无法提交回答"));
    } finally {
      lock.current = false;
    }
    setSubmission(undefined);
  }

  return (
    <form className="question-answer-form" aria-label={t("回答问题")} aria-describedby={promptId}
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}>
      <label className="field-label" htmlFor={answerId}>{t("你的答复")}</label>
      <textarea
        id={answerId}
        className="pending-question-input w-full rounded-lg border border-input bg-background px-2.5 py-2 text-xs text-foreground outline-none focus:border-ring"
        placeholder={t("输入答复…（⌘↵ 提交）")}
        rows={2}
        required
        maxLength={4000}
        aria-busy={submission === "submitting" || undefined}
        readOnly={!ready || Boolean(submission)}
        value={draft.text}
        onChange={(event) => setDraft({ text: event.currentTarget.value })}
        onKeyDown={(event) => {
          if (event.key !== "Enter" || !(event.metaKey || event.ctrlKey) || event.nativeEvent.isComposing) return;
          event.preventDefault();
          event.stopPropagation();
          void submit();
        }}
      />
      {error ? <p className="conversation-question-error" role="alert">{error}</p> : null}
      <div className="conversation-interaction-actions">
        <p className="conversation-question-status" role="status">
          {t(submission === "submitting" ? "正在提交答复…"
            : submission === "saved" ? "答复已保存"
              : waitingInTurn ? "Agent 正在当前回合等待答复" : "可稍后回答，答复将送回原会话")}
        </p>
        <Button size="sm" type="submit" disabled={locked || !trimmed} aria-keyshortcuts="Meta+Enter Control+Enter">
          {t(submissionError ? "重试提交" : "回答并继续")}
        </Button>
      </div>
    </form>
  );
}
