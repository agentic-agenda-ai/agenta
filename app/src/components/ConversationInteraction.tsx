import { ChevronLeftIcon, ChevronRightIcon, HelpCircleIcon } from "lucide-react";
import { useId, useRef, useState, type CSSProperties, type Ref } from "react";
import type { PendingAction, SessionEvent } from "../protocol";
import { dateTime } from "../lib/format";
import { t } from "../lib/i18n";
import {
  getQuestionRequestId,
  isBlockingQuestion,
  isDismissibleQuestion,
  isTextOnlyQuestion,
} from "./conversation-composer-state";
import {
  readQuestionRequest,
  type QuestionItem,
  type QuestionRequest,
} from "../lib/question-request";
import { useConversationWorkspace } from "./ConversationArtifacts";
import { Markdown } from "./Markdown";
import { QuestionAnswer } from "./QuestionAnswer";
import { ComposerBanner } from "./chat/ComposerBanner";
import { Button } from "./t3-ui/button";
import "./conversation-interaction.css";

type SingleChoice = { option: number } | { custom: string };
type MultiChoice = { multi: true; options: number[]; custom?: string };
type Choice = SingleChoice | MultiChoice;
type QuestionAction = "answer" | "cancel" | "dismiss";
type Actions = {
  onAnswer: (requestId: string, answers: Record<string, string[]>) => Promise<unknown>;
  onCancel: () => Promise<unknown>;
  onDismiss?: (requestId: string) => Promise<unknown>;
  canCancel?: boolean;
  disabledReason?: string;
  running?: boolean;
  steerable?: boolean;
  queues?: boolean;
  compact?: boolean;
  approvalId?: string;
  focusRef?: Ref<HTMLFormElement>;
};

type QuestionSwitcher = {
  index: number;
  total: number;
  preview: string;
  onPrev: () => void;
  onNext: () => void;
};

type QuestionDraftUpdater = (updater: (previous: ReadonlyMap<string, Choice>) => ReadonlyMap<string, Choice>) => void;

const noChoices: ReadonlyMap<string, Choice> = new Map();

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

function questionPreview(request: QuestionRequest) {
  const first = request.questions[0];
  const text = (first?.header.trim() || first?.prompt.trim() || "").replace(/\s+/g, " ");
  const chars = Array.from(text);
  return chars.length > 48 ? `${chars.slice(0, 47).join("")}…` : text;
}

export function ConversationInteraction({
  event,
  pendingEvents = [],
  onSelectQuestion,
  ...actions
}: Actions & {
  event: SessionEvent;
  pendingEvents?: readonly SessionEvent[];
  onSelectQuestion?: (requestId: string) => void;
}) {
  const request = readQuestionRequest(event.data);
  const [drafts, setDrafts] = useState<ReadonlyMap<string, ReadonlyMap<string, Choice>>>(() => new Map());
  if (!request) return null;
  // Include the event sequence so a reused RPC request ID starts with a fresh draft.
  const draftKey = `${request.requestId}:${event.seq}`;
  const choices = drafts.get(draftKey) ?? noChoices;
  const setChoices: QuestionDraftUpdater = (updater) => {
    setDrafts((previous) => {
      const next = new Map(previous);
      const updated = updater(next.get(draftKey) ?? noChoices);
      if (updated.size === 0) next.delete(draftKey);
      else next.set(draftKey, updated);
      return next;
    });
  };
  const items = pendingEvents.flatMap((entry) => {
    const parsed = readQuestionRequest(entry.data);
    if (!parsed) return [];
    const requestId = getQuestionRequestId(entry) ?? parsed.requestId;
    return [{ requestId, preview: questionPreview(parsed) }];
  });
  const index = items.findIndex((item) => item.requestId === request.requestId);
  const switcher: QuestionSwitcher | undefined = items.length > 1 && index >= 0
    ? {
        index,
        total: items.length,
        preview: items[index]?.preview ?? "",
        onPrev: () => {
          const target = items[(index - 1 + items.length) % items.length];
          if (target) onSelectQuestion?.(target.requestId);
        },
        onNext: () => {
          const target = items[(index + 1) % items.length];
          if (target) onSelectQuestion?.(target.requestId);
        },
      }
    : undefined;
  const blocking = isBlockingQuestion(event);
  return (
    <QuestionForm
      key={draftKey}
      request={request}
      blocking={blocking}
      textOnly={isTextOnlyQuestion(event)}
      allowDismiss={isDismissibleQuestion(event)}
      switcher={switcher}
      choices={choices}
      setChoices={setChoices}
      {...actions}
    />
  );
}

function QuestionForm({
  request,
  blocking,
  textOnly,
  allowDismiss,
  switcher,
  choices,
  setChoices,
  onAnswer,
  onCancel,
  onDismiss,
  canCancel = true,
  disabledReason,
  running = false,
  steerable = false,
  queues = false,
  compact = false,
  approvalId,
  focusRef,
}: Actions & {
  request: QuestionRequest;
  blocking: boolean;
  textOnly: boolean;
  allowDismiss: boolean;
  switcher?: QuestionSwitcher;
  choices: ReadonlyMap<string, Choice>;
  setChoices: QuestionDraftUpdater;
}) {
  const { openFile } = useConversationWorkspace();
  const radioId = useId();
  const [fold, setFold] = useState<{ approvalId?: string; expanded: boolean }>();
  const expanded = fold && fold.approvalId === approvalId ? fold.expanded : !approvalId;
  const lock = useRef(false);
  const [submitting, setSubmitting] = useState<QuestionAction>();
  const [finished, setFinished] = useState<QuestionAction>();
  const [failed, setFailed] = useState<QuestionAction>();
  const values = request.questions.map((question) => choiceAnswerValues(question, choices.get(question.id)));
  const complete = values.every((list) => list.length > 0);
  const locked = Boolean(disabledReason || submitting || finished);
  const nonBlocking = !blocking;
  const status = finished === "cancel" || submitting === "cancel" ? "正在停止…"
    : finished === "dismiss" ? "已忽略"
    : submitting === "dismiss" ? "正在忽略…"
    : finished === "answer" ? "答案已提交"
    : submitting === "answer" ? "正在提交答复…"
    : disabledReason || (
      textOnly
        ? "等待你的回答（请用文字回复，暂不支持图片或文件）"
        : blocking ? "等待你的回答"
        : queues ? "提交后会排入消息队列"
        : running ? "你可以在回合运行时回答" : "回合已结束，提交后将开启下一轮"
    );
  const asyncHeader = nonBlocking
    ? queues ? "异步提问 · 提交后排队"
      : running ? "异步提问 · Agent 仍在执行" : "异步提问 · 提交后继续执行"
    : undefined;
  const submitLabel = failed === "answer" ? "重试提交"
    : blocking ? "提交答案"
    : queues ? "提交并排队"
    : steerable ? "发送给当前回合" : "提交并继续";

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
    if (action === "dismiss" && !onDismiss) return;
    lock.current = true;
    setSubmitting(action);
    setFailed(undefined);
    try {
      if (action === "answer") {
        const answers = Object.fromEntries(
          request.questions.map((question, index) => [question.id, values[index]!]),
        );
        await onAnswer(request.requestId, answers);
      } else if (action === "dismiss") {
        await onDismiss!(request.requestId);
      } else {
        await onCancel();
      }
      setFinished(action);
      setChoices(() => new Map());
    } catch {
      setFailed(action);
    } finally {
      lock.current = false;
      setSubmitting(undefined);
    }
  }

  return (
    <ComposerBanner.Attachment>
      <ComposerBanner.Root
        variant="info"
        density="spacious"
        className="question-banner"
        data-collapsed={!expanded || undefined}
        style={compact ? { "--composer-banner-padding-block": "8px" } as CSSProperties : undefined}
      >
        {expanded && switcher ? (
          <div className="conversation-interaction-switcher" role="group" aria-label={t("待答复问题")}>
            <button
              type="button"
              className="conversation-interaction-switch"
              aria-label={t("上一条待答问题")}
              disabled={Boolean(submitting)}
              onClick={switcher.onPrev}
            >
              <ChevronLeftIcon className="size-3.5" aria-hidden="true" />
            </button>
            <span className="conversation-interaction-progress" aria-live="polite">
              {t("待答复 {0} / {1}", switcher.index + 1, switcher.total)}
            </span>
            <button
              type="button"
              className="conversation-interaction-switch"
              aria-label={t("下一条待答问题")}
              disabled={Boolean(submitting)}
              onClick={switcher.onNext}
            >
              <ChevronRightIcon className="size-3.5" aria-hidden="true" />
            </button>
            {switcher.preview ? (
              <span className="conversation-interaction-switcher-preview" title={switcher.preview}>
                {switcher.preview}
              </span>
            ) : null}
          </div>
        ) : null}
        <form
          ref={focusRef}
          onFocus={event => {
            if (event.target === event.currentTarget) setFold({ approvalId, expanded: true });
          }}
          className={`conversation-interaction${compact ? " is-compact" : ""}`}
          aria-label={t("回答问题")}
          data-question-id={request.requestId}
          tabIndex={-1}
          onSubmit={(event) => {
            event.preventDefault();
            void act("answer");
          }}>
          <ComposerBanner.FormHeader
            title={asyncHeader ? t(asyncHeader) : questionPreview(request)}
            summary={t("共 {0} 题", request.questions.length)}
            expanded={expanded}
            onToggle={() => setFold({ approvalId, expanded: !expanded })}
          />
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
              {t(failed === "answer" ? "无法提交回答" : failed === "dismiss" ? "无法忽略提问" : "无法停止当前回合")}
            </p>
          ) : null}
          <div className="conversation-interaction-actions">
            <p className="conversation-question-status" role="status">{t(status)}</p>
            {blocking && canCancel ? (
              <Button size="sm" variant="outline" disabled={locked} onClick={() => void act("cancel")}>
                {t("停止当前回合")}
              </Button>
            ) : null}
            {nonBlocking && allowDismiss && onDismiss ? (
              <Button size="sm" variant="ghost" disabled={locked} onClick={() => void act("dismiss")}>
                {t(failed === "dismiss" ? "重试忽略" : "忽略")}
              </Button>
            ) : null}
            <Button
              size="sm"
              variant="default"
              type="submit"
              disabled={locked || !complete}
            >
              {t(submitLabel)}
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
