import { HelpCircleIcon } from "lucide-react";
import { useId, useRef, useState } from "react";
import type { PendingAction } from "../protocol";
import { useConversationDraft } from "../lib/conversation-drafts";
import { dateTime } from "../lib/format";
import { t } from "../lib/i18n";
import { ComposerBanner } from "./chat/ComposerBanner";
import { Button } from "./t3-ui/button";
import "./conversation-interaction.css";

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function readQuestionRequest(data: unknown) {
  if (!isRecord(data) || typeof data.requestId !== "string" || !Array.isArray(data.questions)) return;
  const questions = data.questions.flatMap((question: unknown) => {
    if (!isRecord(question) || typeof question.id !== "string" || typeof question.question !== "string") {
      return [];
    }
    const options = Array.isArray(question.options)
      ? question.options.flatMap((option: unknown) => {
          if (!isRecord(option) || typeof option.label !== "string") return [];
          return [
            {
              label: option.label,
              description: typeof option.description === "string" ? option.description : "",
            },
          ];
        })
      : [];
    return [
      {
        id: question.id,
        prompt: question.question,
        header: typeof question.header === "string" ? question.header : "",
        options,
        allowCustom: question.allowCustom === true,
        secret: question.secret === true,
      },
    ];
  });
  if (questions.length === 0 || questions.length !== data.questions.length) return;
  return { requestId: data.requestId, questions };
}

type QuestionRequest = NonNullable<ReturnType<typeof readQuestionRequest>>;
type Choice = { option: number } | { custom: string };
type Actions = {
  onAnswer: (requestId: string, answers: Record<string, string[]>) => Promise<unknown>;
  onCancel: () => Promise<unknown>;
  disabled?: boolean;
};

export function ConversationInteraction({ data, ...actions }: Actions & { data: unknown }) {
  const request = readQuestionRequest(data);
  return request ? <QuestionForm key={request.requestId} request={request} {...actions} /> : null;
}

function QuestionForm({
  request,
  onAnswer,
  onCancel,
  disabled,
}: Actions & { request: QuestionRequest }) {
  const radioId = useId();
  const lock = useRef(false);
  const [choices, setChoices] = useState<ReadonlyMap<string, Choice>>(new Map());
  const [busy, setBusy] = useState(false);
  const [finished, setFinished] = useState<"answer" | "cancel">();
  const [error, setError] = useState("");
  const values = request.questions.map((question) => {
    const choice = choices.get(question.id);
    return choice && ("custom" in choice ? choice.custom : question.options[choice.option]?.label);
  });
  const complete = values.every((value) => value?.trim());
  const locked = disabled || busy || Boolean(finished);

  function select(questionId: string, choice: Choice) {
    setChoices((previous) => new Map(previous).set(questionId, choice));
  }

  async function act(action: "answer" | "cancel") {
    if (locked || lock.current || (action === "answer" && !complete)) return;
    lock.current = true;
    setBusy(true);
    setError("");
    try {
      if (action === "answer") {
        const answers = Object.fromEntries(
          request.questions.map((question, index) => [question.id, [values[index]!]]),
        );
        await onAnswer(request.requestId, answers);
      } else {
        await onCancel();
      }
      setFinished(action);
      setChoices(new Map());
    } catch {
      setError(t(action === "answer" ? "无法提交回答" : "无法停止当前回合"));
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }

  return (
    <ComposerBanner.Attachment>
      <ComposerBanner.Root variant="info" density="spacious">
        <section className="conversation-interaction" aria-label={t("回答问题")} aria-busy={busy}>
          {request.questions.map((question, index) => {
            const name = `${radioId}-${index}`;
            const choice = choices.get(question.id);
            const custom = choice && "custom" in choice ? choice.custom : undefined;
            return (
              <fieldset key={question.id} disabled={locked} className="space-y-1.5 border-0 p-0">
                <legend className="flex items-center gap-1.5 text-sm font-medium text-foreground">
                  <HelpCircleIcon className="size-3.5 text-info-foreground" aria-hidden="true" />
                  <span>{question.header || question.prompt}</span>
                </legend>
                {question.header && question.prompt !== question.header ? (
                  <p className="text-xs text-muted-foreground">{question.prompt}</p>
                ) : null}
                <div className="space-y-1">
                  {question.options.map((option, optionIndex) => (
                    <label
                      className="conversation-interaction-option flex cursor-pointer items-start gap-2 rounded-lg border border-transparent px-2.5 py-1.5 hover:bg-accent"
                      key={optionIndex}
                    >
                      <input
                        type="radio"
                        name={name}
                        checked={!!choice && "option" in choice && choice.option === optionIndex}
                        onChange={() => select(question.id, { option: optionIndex })}
                      />
                      <span className="text-xs text-foreground">
                        {option.label}
                        {option.description ? (
                          <small className="block text-muted-foreground">{option.description}</small>
                        ) : null}
                      </span>
                    </label>
                  ))}
                  {question.allowCustom && question.options.length > 0 ? (
                    <label className="conversation-interaction-option flex cursor-pointer items-center gap-2 rounded-lg border border-transparent px-2.5 py-1.5 hover:bg-accent">
                      <input
                        type="radio"
                        name={name}
                        checked={custom !== undefined}
                        onChange={() => select(question.id, { custom: "" })}
                      />
                      <span className="text-xs text-foreground">{t("使用自定义答案")}</span>
                    </label>
                  ) : null}
                  {question.allowCustom && (!question.options.length || custom !== undefined) ? (
                    <input
                      className="conversation-interaction-custom mt-1 h-8 w-full rounded-lg border border-input bg-background px-2.5 text-xs text-foreground outline-none focus:border-ring"
                      type={question.secret ? "password" : "text"}
                      aria-label={t("自定义答案")}
                      autoComplete="off"
                      autoFocus={custom !== undefined}
                      value={custom ?? ""}
                      onChange={(event) => select(question.id, { custom: event.currentTarget.value })}
                      onKeyDown={(event) => {
                        if (event.key === "Enter" && !event.nativeEvent.isComposing) {
                          event.preventDefault();
                          event.stopPropagation();
                          void act("answer");
                        }
                      }}
                    />
                  ) : null}
                </div>
              </fieldset>
            );
          })}
          <div className="conversation-interaction-actions mt-2.5 flex flex-wrap items-center justify-end gap-2">
            {error ? (
              <p className="me-auto text-xs text-error-foreground" role="alert">
                {error}
              </p>
            ) : null}
            {finished ? (
              <p className="me-auto text-xs text-muted-foreground" role="status">
                {t(finished === "cancel" ? "正在停止…" : "答案已提交")}
              </p>
            ) : null}
            <Button size="sm" variant="outline" disabled={locked} onClick={() => void act("cancel")}>
              {t("停止当前回合")}
            </Button>
            <Button
              size="sm"
              variant="default"
              disabled={locked || !complete}
              onClick={() => void act("answer")}
            >
              {t("提交答案")}
            </Button>
          </div>
        </section>
      </ComposerBanner.Root>
    </ComposerBanner.Attachment>
  );
}

export function PendingQuestionBanner({
  questions,
  disabled,
  onAnswer,
}: {
  questions: PendingAction[];
  disabled?: boolean;
  onAnswer: (action: PendingAction, answer: string) => Promise<boolean>;
}) {
  if (!questions.length) return null;
  return (
    <ComposerBanner.Attachment>
      <ComposerBanner.Root variant="info" density="spacious">
        <section className="conversation-interaction pending-question-banner" aria-label={t("Agent 提问")}>
          {questions.map((action) => (
            <PendingQuestionItem
              key={action.id}
              action={action}
              disabled={disabled}
              onAnswer={onAnswer}
            />
          ))}
        </section>
      </ComposerBanner.Root>
    </ComposerBanner.Attachment>
  );
}

function PendingQuestionItem({
  action,
  disabled,
  onAnswer,
}: {
  action: PendingAction;
  disabled?: boolean;
  onAnswer: (action: PendingAction, answer: string) => Promise<boolean>;
}) {
  const { draft, setDraft, clearDraft, ready, error: draftError } = useConversationDraft(
    `todo-answer:${action.id}`,
  );
  const lock = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const trimmed = draft.text.trim();
  const locked = Boolean(disabled) || busy || !ready;

  async function submit() {
    if (locked || lock.current || !trimmed) return;
    lock.current = true;
    setBusy(true);
    setError("");
    try {
      const ok = await onAnswer(action, trimmed);
      if (ok) {
        clearDraft(draft);
      } else {
        setError(t("无法提交回答"));
      }
    } catch (caught) {
      setError(caught instanceof Error ? t(caught.message) : t("无法提交回答"));
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }

  return (
    <div className="pending-question-item space-y-2" data-action-id={action.id}>
      <div className="flex items-center gap-1.5 text-sm font-medium text-foreground">
        <HelpCircleIcon className="size-3.5 shrink-0 text-info-foreground" aria-hidden="true" />
        <span>{t("Agent 提问")}</span>
        <span className="ms-auto text-[11px] font-normal text-muted-foreground">
          {dateTime(action.createdAt)}
        </span>
      </div>
      <p className="pending-question-text text-xs leading-relaxed text-foreground whitespace-pre-wrap">
        {action.detail}
      </p>
      <textarea
        className="pending-question-input w-full rounded-lg border border-input bg-background px-2.5 py-2 text-xs text-foreground outline-none focus:border-ring"
        aria-label={t("你的答复")}
        placeholder={t("输入答复…（⌘↵ 提交）")}
        rows={2}
        maxLength={4000}
        disabled={locked}
        value={draft.text}
        onChange={(event) => setDraft({ text: event.currentTarget.value })}
        onKeyDown={(event) => {
          if (
            event.key === "Enter" &&
            (event.metaKey || event.ctrlKey) &&
            !event.nativeEvent.isComposing &&
            trimmed
          ) {
            event.preventDefault();
            event.stopPropagation();
            void submit();
          }
        }}
      />
      <div className="conversation-interaction-actions flex flex-wrap items-center justify-end gap-2">
        {error || draftError ? (
          <p className="me-auto text-xs text-error-foreground" role="alert">
            {error || draftError?.message}
          </p>
        ) : null}
        <Button
          size="sm"
          variant="default"
          disabled={locked || !trimmed}
          onClick={() => void submit()}
        >
          {t(busy ? "处理中…" : "回答并继续")}
        </Button>
      </div>
    </div>
  );
}
