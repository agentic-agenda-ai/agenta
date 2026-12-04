import { useId, useRef, useState } from "react";
import { t } from "../lib/i18n";
import "./conversation-interaction.css";

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function readQuestionRequest(data: unknown) {
  if (!isRecord(data) || typeof data.requestId !== "string" || !Array.isArray(data.questions)) return;
  const questions = data.questions.flatMap((question: unknown) => {
    if (!isRecord(question) || typeof question.id !== "string" || typeof question.question !== "string") return [];
    const options = Array.isArray(question.options) ? question.options.flatMap((option: unknown) => {
      if (!isRecord(option) || typeof option.label !== "string") return [];
      return [{ label: option.label, description: typeof option.description === "string" ? option.description : "" }];
    }) : [];
    return [{
      id: question.id,
      prompt: question.question,
      header: typeof question.header === "string" ? question.header : "",
      options,
      allowCustom: question.allowCustom === true,
      secret: question.secret === true,
    }];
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

function QuestionForm({ request, onAnswer, onCancel, disabled }: Actions & { request: QuestionRequest }) {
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
        const answers = Object.fromEntries(request.questions.map((question, index) => [question.id, [values[index]!]]));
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
    <section className="conversation-interaction" aria-label={t("回答问题")} aria-busy={busy}>
      {request.questions.map((question, index) => {
        const name = `${radioId}-${index}`;
        const choice = choices.get(question.id);
        const custom = choice && "custom" in choice ? choice.custom : undefined;
        return (
          <fieldset key={question.id} disabled={locked}>
            <legend>{question.header || question.prompt}</legend>
            {question.header && question.prompt !== question.header ? <p>{question.prompt}</p> : null}
            {question.options.map((option, optionIndex) => (
              <label className="conversation-interaction-option" key={optionIndex}>
                <input type="radio" name={name} checked={!!choice && "option" in choice && choice.option === optionIndex}
                  onChange={() => select(question.id, { option: optionIndex })} />
                <span>{option.label}{option.description ? <small>{option.description}</small> : null}</span>
              </label>
            ))}
            {question.allowCustom && question.options.length > 0 ? (
              <label className="conversation-interaction-option">
                <input type="radio" name={name} checked={custom !== undefined}
                  onChange={() => select(question.id, { custom: "" })} />
                <span>{t("使用自定义答案")}</span>
              </label>
            ) : null}
            {question.allowCustom && (!question.options.length || custom !== undefined) ? (
              <input className="conversation-interaction-custom" type={question.secret ? "password" : "text"}
                aria-label={t("自定义答案")} autoComplete="off" autoFocus={custom !== undefined} value={custom ?? ""}
                onChange={(event) => select(question.id, { custom: event.currentTarget.value })}
                onKeyDown={(event) => {
                  if (event.key === "Enter" && !event.nativeEvent.isComposing) {
                    event.preventDefault();
                    event.stopPropagation();
                    void act("answer");
                  }
                }} />
            ) : null}
          </fieldset>
        );
      })}
      <div className="conversation-interaction-actions">
        {error ? <p role="alert">{error}</p> : null}
        {finished ? <p role="status">{t(finished === "cancel" ? "正在停止…" : "答案已提交")}</p> : null}
        <button type="button" disabled={locked} onClick={() => void act("cancel")}>{t("停止当前回合")}</button>
        <button type="button" disabled={locked || !complete} onClick={() => void act("answer")}>{t("提交答案")}</button>
      </div>
    </section>
  );
}
