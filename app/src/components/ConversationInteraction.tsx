import { HelpCircleIcon } from "lucide-react";
import { useId, useRef, useState } from "react";
import type { PendingAction, SessionEvent } from "../protocol";
import { dateTime } from "../lib/format";
import { t } from "../lib/i18n";
import { useConversationWorkspace } from "./ConversationArtifacts";
import { Markdown } from "./Markdown";
import { QuestionAnswer } from "./QuestionAnswer";
import { isBlockingQuestion, isTextOnlyQuestion } from "./conversation-composer-state";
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
        multiSelect: question.multiSelect === true,
        secret: question.secret === true,
      },
    ];
  });
  if (questions.length === 0 || questions.length !== data.questions.length) return;
  return { requestId: data.requestId, questions };
}

type QuestionRequest = NonNullable<ReturnType<typeof readQuestionRequest>>;
type QuestionItem = QuestionRequest["questions"][number];
type SingleChoice = { option: number } | { custom: string };
type MultiChoice = { multi: true; options: number[]; custom?: string };
type Choice = SingleChoice | MultiChoice;
type QuestionAction = "answer" | "cancel";
type Actions = {
  onAnswer: (requestId: string, answers: Record<string, string[]>) => Promise<unknown>;
  onCancel: () => Promise<unknown>;
  canCancel?: boolean;
  disabledReason?: string;
};

function choiceAnswerValues(question: QuestionItem, choice: Choice | undefined): string[] {
  if (!choice) return [];
  if ("multi" in choice) {
    const picked = choice.options
      .map((idx) => question.options[idx]?.label?.trim())
      .filter((label): label is string => Boolean(label));
    if (choice.custom?.trim()) picked.push(choice.custom.trim());
    return picked;
  }
  const single = "custom" in choice ? choice.custom : question.options[choice.option]?.label;
  return single?.trim() ? [single.trim()] : [];
}

export function ConversationInteraction({ event, ...actions }: Actions & { event: SessionEvent }) {
  const request = readQuestionRequest(event.data);
  return request ? (
    <QuestionForm
      key={request.requestId}
      request={request}
      blocking={isBlockingQuestion(event)}
      textOnly={isTextOnlyQuestion(event)}
      {...actions}
    />
  ) : null;
}

function QuestionForm({
  request,
  blocking,
  textOnly,
  onAnswer,
  onCancel,
  canCancel = true,
  disabledReason,
}: Actions & { request: QuestionRequest; blocking: boolean; textOnly: boolean }) {
  const { openFile } = useConversationWorkspace();
  const radioId = useId();
  const lock = useRef(false);
  const [choices, setChoices] = useState<ReadonlyMap<string, Choice>>(new Map());
  const [submitting, setSubmitting] = useState<QuestionAction>();
  const [finished, setFinished] = useState<QuestionAction>();
  const [failed, setFailed] = useState<QuestionAction>();
  const values = request.questions.map((question) => choiceAnswerValues(question, choices.get(question.id)));
  const complete = values.every((list) => list.length > 0);
  const locked = Boolean(disabledReason || submitting || finished);
  const status = finished === "cancel" || submitting === "cancel" ? "正在停止…"
    : finished === "answer" ? "答案已提交"
    : submitting === "answer" ? "正在提交答复…"
    : disabledReason || (
      textOnly
        ? "等待你的回答（请用文字回复，暂不支持图片或文件）"
        : blocking ? "等待你的回答" : "你可以在回合运行时回答"
    );

  function select(questionId: string, choice: Choice) {
    setChoices((previous) => new Map(previous).set(questionId, choice));
  }

  function toggleMultiOption(questionId: string, optionIndex: number) {
    setChoices((previous) => {
      const next = new Map(previous);
      const current = next.get(questionId);
      const existing: MultiChoice = current && "multi" in current
        ? current
        : { multi: true, options: [] };
      const options = existing.options.includes(optionIndex)
        ? existing.options.filter((idx) => idx !== optionIndex)
        : [...existing.options, optionIndex];
      next.set(questionId, { ...existing, options });
      return next;
    });
  }

  function setMultiCustom(questionId: string, custom: string | undefined) {
    setChoices((previous) => {
      const next = new Map(previous);
      const current = next.get(questionId);
      const existing: MultiChoice = current && "multi" in current
        ? current
        : { multi: true, options: [] };
      next.set(questionId, { ...existing, custom });
      return next;
    });
  }

  async function act(action: QuestionAction) {
    if (locked || lock.current || (action === "answer" && !complete)) return;
    lock.current = true;
    setSubmitting(action);
    setFailed(undefined);
    try {
      if (action === "answer") {
        const answers = Object.fromEntries(
          request.questions.map((question, index) => [question.id, values[index]!]),
        );
        await onAnswer(request.requestId, answers);
      } else {
        await onCancel();
      }
      setFinished(action);
      setChoices(new Map());
    } catch {
      setFailed(action);
    } finally {
      lock.current = false;
      setSubmitting(undefined);
    }
  }

  return (
    <ComposerBanner.Attachment>
      <ComposerBanner.Root variant="info" density="spacious">
        <form className="conversation-interaction" aria-label={t("回答问题")} onSubmit={(event) => {
          event.preventDefault();
          void act("answer");
        }}>
          <div className="conversation-interaction-body" aria-busy={Boolean(submitting)}>
            {request.questions.map((question, index) => {
              const name = `${radioId}-${index}`;
              const promptId = `${name}-prompt`;
              const header = question.header.trim();
              const showHeader = header !== "" && header !== question.prompt.trim();
              const choice = choices.get(question.id);
              const multi = question.multiSelect;
              const multiChoice = multi && choice && "multi" in choice ? choice : undefined;
              const custom = multi
                ? multiChoice?.custom
                : choice && "custom" in choice ? choice.custom : undefined;
              return (
                <fieldset key={question.id} className="space-y-1.5"
                  aria-labelledby={showHeader ? undefined : promptId} aria-describedby={showHeader ? promptId : undefined}>
                  {showHeader ? <legend className="text-sm text-foreground" dir="auto">{header}</legend> : null}
                  <div id={promptId} className="question-markdown text-foreground" dir="auto">
                    <Markdown text={question.prompt} onOpenFile={openFile} />
                  </div>
                  {question.options.map((option, optionIndex) => {
                    const description = option.description.trim();
                    const descriptionId = description && description !== option.label.trim()
                      ? `${name}-${optionIndex}-description` : undefined;
                    const checked = multi
                      ? Boolean(multiChoice?.options.includes(optionIndex))
                      : Boolean(choice && "option" in choice && choice.option === optionIndex);
                    return (
                      <div key={optionIndex}>
                        <label className="conversation-interaction-option flex items-start gap-2 rounded-lg px-2.5 py-1.5 hover:bg-accent">
                          <input
                            type={multi ? "checkbox" : "radio"}
                            name={multi ? undefined : name}
                            aria-describedby={descriptionId}
                            disabled={locked}
                            checked={checked}
                            onChange={() =>
                              multi
                                ? toggleMultiOption(question.id, optionIndex)
                                : select(question.id, { option: optionIndex })
                            }
                          />
                          <span className="text-xs text-foreground">{option.label}</span>
                        </label>
                        {descriptionId ? (
                          <div id={descriptionId} className="question-markdown conversation-option-description text-muted-foreground" dir="auto">
                            <Markdown text={option.description} onOpenFile={openFile} />
                          </div>
                        ) : null}
                      </div>
                    );
                  })}
                  {question.allowCustom && question.options.length > 0 ? (
                    <label className="conversation-interaction-option flex items-center gap-2 rounded-lg px-2.5 py-1.5 hover:bg-accent">
                      <input
                        type={multi ? "checkbox" : "radio"}
                        name={multi ? undefined : name}
                        disabled={locked}
                        checked={custom !== undefined}
                        onChange={() =>
                          multi
                            ? setMultiCustom(question.id, custom !== undefined ? undefined : "")
                            : select(question.id, { custom: "" })
                        }
                      />
                      <span className="text-xs text-foreground">{t("使用自定义答案")}</span>
                    </label>
                  ) : null}
                  {question.allowCustom && (!question.options.length || custom !== undefined) ? (
                    <input
                      className="conversation-interaction-custom mt-1 h-8 w-full rounded-lg border border-input bg-background px-2.5 text-xs text-foreground outline-none focus:border-ring"
                      type={question.secret ? "password" : "text"}
                      aria-label={t("自定义答案")}
                      aria-describedby={promptId}
                      autoComplete="off"
                      autoFocus={custom !== undefined}
                      readOnly={locked}
                      value={custom ?? ""}
                      onChange={(event) =>
                        multi
                          ? setMultiCustom(question.id, event.currentTarget.value)
                          : select(question.id, { custom: event.currentTarget.value })
                      }
                      onKeyDown={(event) => {
                        if (event.key !== "Enter") return;
                        event.preventDefault();
                        event.stopPropagation();
                        if (!event.nativeEvent.isComposing) void act("answer");
                      }}
                    />
                  ) : null}
                </fieldset>
              );
            })}
          </div>
          {failed ? (
            <p className="conversation-question-error" role="alert">
              {t(failed === "answer" ? "无法提交回答" : "无法停止当前回合")}
            </p>
          ) : null}
          <div className="conversation-interaction-actions">
            <p className="conversation-question-status" role="status">{t(status)}</p>
            {canCancel ? (
              <Button size="sm" variant="outline" disabled={locked} onClick={() => void act("cancel")}>
                {t("停止当前回合")}
              </Button>
            ) : null}
            <Button
              size="sm"
              variant="default"
              type="submit"
              disabled={locked || !complete}
            >
              {t(failed === "answer" ? "重试提交" : "提交答案")}
            </Button>
          </div>
        </form>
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
  const { openFile } = useConversationWorkspace();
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
              onOpenFile={openFile}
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
  onOpenFile,
  onAnswer,
}: {
  action: PendingAction;
  disabled?: boolean;
  onOpenFile?: (path: string) => void;
  onAnswer: (action: PendingAction, answer: string) => Promise<boolean>;
}) {
  const promptId = useId();

  return (
    <div className="pending-question-item space-y-2" data-action-id={action.id}>
      <div className="flex flex-wrap items-center gap-1.5 text-sm font-medium text-foreground">
        <HelpCircleIcon className="size-3.5 shrink-0 text-info-foreground" aria-hidden="true" />
        <span>{t("Agent 提问")}</span>
        <span className="ms-auto text-[11px] font-normal text-muted-foreground">
          {dateTime(action.createdAt)}
        </span>
      </div>
      <div id={promptId} className="question-markdown text-foreground" dir="auto">
        <Markdown text={action.detail} onOpenFile={onOpenFile} />
      </div>
      <QuestionAnswer id={action.id} promptId={promptId} disabled={disabled} waitUntil={action.questionWaitUntil}
        onAnswer={(answer) => onAnswer(action, answer)} />
    </div>
  );
}
