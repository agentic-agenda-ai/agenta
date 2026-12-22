import { AlertTriangleIcon } from "lucide-react";
import { useId, useState } from "react";
import { t } from "../../lib/i18n";
import { cn } from "../../lib/cn";
import { runtimeLabel } from "../../lib/format";
import type { ElicitationField, ElicitationFieldOption, RuntimeKind, Session } from "../../protocol";
import { Button } from "../t3-ui/button";
import { Markdown } from "../Markdown";
import { ComposerBanner } from "./ComposerBanner";

type FormValue = string | boolean | string[];
type FormValues = Record<string, FormValue>;

function initialFormValues(fields: readonly ElicitationField[]): FormValues {
  const values: FormValues = {};
  for (const field of fields) {
    const value = field.defaultValue;
    switch (field.kind) {
      case "boolean":
        values[field.name] = value === true;
        break;
      case "multi_select":
        values[field.name] = Array.isArray(value)
          ? value.filter((item): item is string => typeof item === "string")
          : [];
        break;
      case "number":
      case "integer":
        values[field.name] = typeof value === "number" && Number.isFinite(value) ? String(value) : "";
        break;
      default:
        values[field.name] = typeof value === "string" ? value : value == null ? "" : String(value);
    }
  }
  return values;
}

function elicitationOptionDescription(option: ElicitationFieldOption) {
  const description = option.description?.trim() ?? "";
  return description && description !== option.label.trim() ? description : undefined;
}

function inputType(format: string | null | undefined) {
  switch (format) {
    case "email":
    case "url":
    case "date":
    case "datetime-local":
      return format;
    default:
      return "text";
  }
}

function sanitizedAuthorizationUrl(raw: string | null | undefined) {
  if (!raw) return null;
  try {
    const url = new URL(raw);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    return `${url.host}${url.pathname}`;
  } catch {
    return null;
  }
}

function comparableApprovalText(value: string) {
  return value.replace(/\r\n?/g, "\n").trim();
}

function buildFormContent(
  fields: readonly ElicitationField[],
  values: FormValues,
): { content: Record<string, unknown>; error?: string } {
  const content: Record<string, unknown> = {};
  for (const field of fields) {
    const value = values[field.name];
    switch (field.kind) {
      case "boolean":
        content[field.name] = value === true;
        break;
      case "multi_select": {
        const selected = Array.isArray(value) ? value : [];
        if (selected.length === 0) {
          if (field.required) return { content, error: t("字段 {0} 不能为空", field.label) };
          break;
        }
        if (field.minItems != null && selected.length < field.minItems) {
          return { content, error: t("字段 {0} 至少需要选择 {1} 项", field.label, field.minItems) };
        }
        if (field.maxItems != null && selected.length > field.maxItems) {
          return { content, error: t("字段 {0} 最多允许选择 {1} 项", field.label, field.maxItems) };
        }
        content[field.name] = selected;
        break;
      }
      case "number":
      case "integer": {
        const raw = typeof value === "string" ? value.trim() : "";
        if (!raw) {
          if (field.required) return { content, error: t("字段 {0} 不能为空", field.label) };
          break;
        }
        const number = Number(raw);
        if (!Number.isFinite(number)) {
          return { content, error: t("字段 {0} 必须是数字", field.label) };
        }
        if (field.kind === "integer" && !Number.isInteger(number)) {
          return { content, error: t("字段 {0} 必须是整数", field.label) };
        }
        if (field.minimum != null && number < field.minimum) {
          return { content, error: t("字段 {0} 不能小于 {1}", field.label, field.minimum) };
        }
        if (field.maximum != null && number > field.maximum) {
          return { content, error: t("字段 {0} 不能大于 {1}", field.label, field.maximum) };
        }
        content[field.name] = number;
        break;
      }
      case "single_select": {
        const raw = typeof value === "string" ? value : "";
        if (!raw) {
          if (field.required) return { content, error: t("字段 {0} 不能为空", field.label) };
          break;
        }
        if (field.options?.length && !field.options.some((option) => option.value === raw)) {
          return { content, error: t("字段 {0} 不是有效选项", field.label) };
        }
        content[field.name] = raw;
        break;
      }
      default: {
        const raw = typeof value === "string" ? value : "";
        if (!raw.trim()) {
          if (field.required) return { content, error: t("字段 {0} 不能为空", field.label) };
          break;
        }
        const length = Array.from(raw).length;
        if (field.minLength != null && length < field.minLength) {
          return { content, error: t("字段 {0} 至少需要 {1} 个字符", field.label, field.minLength) };
        }
        if (field.maxLength != null && length > field.maxLength) {
          return { content, error: t("字段 {0} 最多允许 {1} 个字符", field.label, field.maxLength) };
        }
        content[field.name] = raw;
      }
    }
  }
  return { content };
}

const fieldInputClass = cn(
  "h-7 w-full rounded-md border border-input bg-background px-2 text-xs text-foreground outline-none",
  "focus:border-ring disabled:opacity-60",
);

export function ApprovalBanner({
  pending,
  requester,
  disabled,
  submitting,
  submitted,
  failed,
  errorMessage,
  online,
  runtime,
  onDecide,
}: {
  pending: NonNullable<Session["pendingApproval"]>;
  requester?: string;
  disabled: boolean;
  submitting: boolean;
  submitted: boolean;
  failed: boolean;
  errorMessage?: string;
  online: boolean;
  runtime?: RuntimeKind;
  onDecide: (decision: string, content?: Record<string, unknown>) => void;
}) {
  // Older fixtures can omit `kind`; the payload itself still tells us what the
  // request is, and the source label must not disappear for those sessions.
  const kind = pending.kind ?? (pending.elicitation ? "elicitation" : pending.command ? "command" : "other");
  const elicitation = kind === "elicitation" ? pending.elicitation : null;
  const formFields = elicitation?.mode === "form" ? elicitation.fields ?? [] : [];
  const hasForm = formFields.length > 0;
  const [expanded, setExpanded] = useState(true);
  const [values, setValues] = useState<FormValues>(() => initialFormValues(formFields));
  const [validationError, setValidationError] = useState<string>();
  const baseId = useId();

  const serverName = elicitation?.serverName?.trim();
  const runtimeName = runtime ? runtimeLabel[runtime] : undefined;
  const actionLabel = kind === "command"
    ? t("执行命令")
    : kind === "file_change"
      ? t("修改文件")
      : kind === "user_input"
        ? t("回答问题")
        : kind === "elicitation"
          ? elicitation?.mode === "url"
            ? t("完成授权")
            : elicitation?.mode === "unsupported"
              ? t("授权请求")
              : hasForm ? t("填写表单") : t("确认操作")
          : t("确认操作");
  const sourceName = serverName
    ? (/^mcp(?:\b|[\s:·_-])/i.test(serverName) ? serverName : `MCP · ${serverName}`)
    : runtimeName;
  const sourceLabel = kind === "elicitation"
    ? sourceName ?? actionLabel
    : [sourceName ?? (kind === "command" || kind === "file_change" ? "Codex" : undefined), actionLabel]
        .filter(Boolean).join(" · ");
  const headingFallback = kind === "elicitation" && sourceName
    ? `${sourceName} · ${actionLabel}`
    : sourceLabel;
  const pendingTitle = pending.title?.trim() ?? "";
  let cleanTitle = pendingTitle
    .replace(/^需要批准[：:]\s*/, "")
    .replace(/^等待回答\s*[·:]\s*/, "")
    .trim();
  if (serverName) {
    const escaped = serverName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const withoutServer = cleanTitle
      .replace(new RegExp(`^${escaped}\\s*(?:[·:：-]\\s*)?(?:的)?\\s*`), "")
      .trim();
    // Only trim the generic "request" prefix once the server name is gone;
    // otherwise a plain "请求确认" title would lose its verb.
    if (withoutServer !== cleanTitle) cleanTitle = withoutServer.replace(/^请求/, "").trim();
  }
  const detail = pending.detail?.trim() ?? "";
  const rawCommand = pending.command ?? "";
  const normalizedCommand = comparableApprovalText(rawCommand);
  const normalizedCleanTitle = comparableApprovalText(cleanTitle);
  // ACP may put the whole command in `title` as "需要批准：<command>".
  // Only an exact cleanTitle/command match removes the duplicate title. A
  // title-only command approval may move its long title into the code area.
  const commandMatchesTitle = Boolean(normalizedCommand) && normalizedCommand === normalizedCleanTitle;
  const titleOnlyCommand = !normalizedCommand && kind === "command" &&
    (cleanTitle.includes("\n") || cleanTitle.length >= 200);
  const commandText = normalizedCommand ? rawCommand : titleOnlyCommand ? cleanTitle : "";
  const shownCommand = comparableApprovalText(commandText);
  const displayTitle = (
    commandMatchesTitle ||
    titleOnlyCommand ||
    !cleanTitle ||
    cleanTitle === actionLabel ||
    cleanTitle === sourceLabel
  ) ? "" : cleanTitle;
  const headingText = displayTitle || headingFallback;
  const title = headingText || requester || t("审批");
  const normalizedDetail = comparableApprovalText(detail);
  const titleVariants = [pendingTitle, headingText].map(comparableApprovalText).filter(Boolean);
  const detailRepeatsTitle = Boolean(normalizedDetail) && titleVariants.includes(normalizedDetail);
  const showCommand = Boolean(shownCommand);
  const unsupportedReason = elicitation?.unsupportedReason?.trim() ?? "";
  const showReason = elicitation?.mode === "unsupported" && Boolean(unsupportedReason);
  const showDetail = elicitation?.mode === "unsupported"
    ? !showReason && Boolean(detail)
    : Boolean(detail);
  const showDetailText = showDetail && !detailRepeatsTitle && !(showCommand && normalizedDetail === shownCommand);
  const rawUrl = elicitation?.url?.trim() ?? "";
  const safeUrl = elicitation?.mode === "url" ? sanitizedAuthorizationUrl(rawUrl) : null;
  const pendingOptions = pending.options ?? [];
  const options = elicitation?.mode === "unsupported"
    ? pendingOptions.filter((option) => option.id !== "accept")
    : pendingOptions;
  const genericFailure = t("无法提交审批决定，请重试。");

  function updateValue(name: string, value: FormValue) {
    setValues((current) => ({ ...current, [name]: value }));
    setValidationError(undefined);
  }

  function decide(decision: string) {
    if (disabled) return;
    if (decision === "accept" && hasForm) {
      const result = buildFormContent(formFields, values);
      if (result.error) {
        setValidationError(result.error);
        return;
      }
      setValidationError(undefined);
      onDecide(decision, result.content);
      return;
    }
    setValidationError(undefined);
    onDecide(decision);
  }

  function renderField(field: ElicitationField) {
    const id = `${baseId}-${field.name}`;
    const value = values[field.name];
    const required = field.required
      ? <span className="text-warning" aria-hidden="true"> *</span>
      : null;
    const description = field.description
      ? <p className="m-0 text-[11px] leading-snug text-muted-foreground">{field.description}</p>
      : null;
    const label = <label className="text-xs font-medium text-foreground" htmlFor={id}>
      {field.label}{required}
    </label>;

    switch (field.kind) {
      case "boolean":
        return <div key={field.name} className="grid gap-1">
          <label className="flex items-center gap-2 text-xs text-foreground">
            <input type="checkbox" name={field.name} checked={value === true} disabled={disabled}
              onChange={(event) => updateValue(field.name, event.currentTarget.checked)} />
            <span>{field.label}</span>
          </label>
          {description}
        </div>;
      case "multi_select": {
        const selected = Array.isArray(value) ? value : [];
        return <fieldset key={field.name} className="grid gap-1">
          <legend className="text-xs font-medium text-foreground">{field.label}{required}</legend>
          <div className="grid gap-1">
            {(field.options ?? []).map((option) => {
              const optionDescription = elicitationOptionDescription(option);
              return <div key={option.value}>
                <label className="approval-elicitation-option flex items-start gap-2 text-xs text-foreground">
                  <input type="checkbox" name={field.name} value={option.value} className="mt-0.5"
                    checked={selected.includes(option.value)} disabled={disabled}
                    onChange={(event) => updateValue(field.name, event.currentTarget.checked
                      ? [...selected, option.value]
                      : selected.filter((item) => item !== option.value))} />
                  <span>{option.label}</span>
                </label>
                {optionDescription ? (
                  <div className="approval-elicitation-option-description question-markdown ps-6 text-[11px] leading-snug text-muted-foreground" dir="auto">
                    <Markdown text={optionDescription} />
                  </div>
                ) : null}
              </div>;
            })}
          </div>
          {description}
        </fieldset>;
      }
      case "single_select": {
        const current = typeof value === "string" ? value : "";
        const hasDefault = typeof field.defaultValue === "string" && field.defaultValue !== "";
        const fieldOptions = field.options ?? [];
        if (!fieldOptions.some((option) => elicitationOptionDescription(option))) {
          return <div key={field.name} className="grid gap-1">
            {label}
            <select id={id} name={field.name} className={fieldInputClass} value={current}
              disabled={disabled} onChange={(event) => updateValue(field.name, event.currentTarget.value)}>
              {!hasDefault ? <option value="">{t("请选择…")}</option> : null}
              {fieldOptions.map((option) => <option key={option.value} value={option.value}>
                {option.label}
              </option>)}
            </select>
            {description}
          </div>;
        }
        return <fieldset key={field.name} className="grid gap-1">
          <legend className="text-xs font-medium text-foreground">{field.label}{required}</legend>
          <div className="grid gap-1">
            {!field.required && !hasDefault ? <label
              className="approval-elicitation-option flex items-start gap-2 text-xs text-muted-foreground">
              <input type="radio" name={field.name} value="" className="mt-0.5"
                checked={current === ""} disabled={disabled}
                onChange={() => updateValue(field.name, "")} />
              <span>{t("不选择")}</span>
            </label> : null}
            {fieldOptions.map((option) => {
              const optionDescription = elicitationOptionDescription(option);
              return <div key={option.value}>
                <label className="approval-elicitation-option flex items-start gap-2 text-xs text-foreground">
                  <input type="radio" name={field.name} value={option.value} className="mt-0.5"
                    checked={current === option.value} disabled={disabled}
                    onChange={(event) => updateValue(field.name, event.currentTarget.value)} />
                  <span>{option.label}</span>
                </label>
                {optionDescription ? (
                  <div className="approval-elicitation-option-description question-markdown ps-6 text-[11px] leading-snug text-muted-foreground" dir="auto">
                    <Markdown text={optionDescription} />
                  </div>
                ) : null}
              </div>;
            })}
          </div>
          {description}
        </fieldset>;
      }
      case "number":
      case "integer":
        return <div key={field.name} className="grid gap-1">
          {label}
          <input id={id} name={field.name} className={fieldInputClass} type="number"
            inputMode={field.kind === "integer" ? "numeric" : "decimal"}
            step={field.kind === "integer" ? "1" : "any"}
            value={typeof value === "string" ? value : ""} disabled={disabled}
            onChange={(event) => updateValue(field.name, event.currentTarget.value)} />
          {description}
        </div>;
      default:
        return <div key={field.name} className="grid gap-1">
          {label}
          <input id={id} name={field.name} className={fieldInputClass} type={inputType(field.format)}
            value={typeof value === "string" ? value : ""} disabled={disabled} autoComplete="off"
            onChange={(event) => updateValue(field.name, event.currentTarget.value)} />
          {description}
        </div>;
    }
  }

  return (
    <ComposerBanner.Root
      detached
      variant="default"
      density="comfortable"
      className="approval-card chat-content-lane"
      role="region"
      aria-label={[requester, title].filter(Boolean).join(" · ")}
      data-approval-id={pending.id}
      data-collapsed={!expanded || undefined}
    >
      <ComposerBanner.Row layout="approval" className="flex-[0_1_auto] min-h-0 overflow-hidden">
        <ComposerBanner.Icon>
          <AlertTriangleIcon className="size-3.5 text-warning" aria-hidden="true" />
        </ComposerBanner.Icon>
        <ComposerBanner.Content className="flex-col items-stretch gap-2 self-stretch min-h-0 max-h-full overflow-hidden">
          {hasForm && <ComposerBanner.FormHeader
            title={[sourceLabel, requester, displayTitle].filter(Boolean).join(" · ")}
            summary={t("{0} 个字段", formFields.length)}
            expanded={expanded}
            onToggle={() => setExpanded(!expanded)}
          />}
          <div className="todo-approval-detail w-full min-h-0 overflow-y-auto overscroll-contain text-xs text-muted-foreground">
            {!hasForm && displayTitle ? (
              <div className="approval-kicker">
                <span className="approval-source" data-approval-source={sourceLabel}>{sourceLabel}</span>
                {requester ? <span className="approval-requester">{requester}</span> : null}
              </div>
            ) : null}
            {!hasForm && <h3 className="approval-title m-0" data-approval-source={displayTitle ? undefined : sourceLabel}>
              {headingText}
            </h3>}
            {!hasForm && !displayTitle && requester ? <span className="approval-requester">{requester}</span> : null}
            {showReason ? <p className="m-0 whitespace-pre-wrap break-words leading-relaxed">{unsupportedReason}</p> : null}
            {showDetailText ? <p className="m-0 whitespace-pre-wrap break-words leading-relaxed" data-approval-detail="">{detail}</p> : null}
            {elicitation?.mode === "url" ? (
              <div className="grid gap-1.5">
                {safeUrl ? (
                  <>
                    <code className="block max-w-full overflow-x-auto whitespace-pre-wrap break-all rounded-md border border-border bg-code px-2.5 py-1.5 font-mono text-xs text-foreground"
                      data-tooltip={safeUrl}>{safeUrl}</code>
                    {window.agenta?.openExternal ? (
                      <Button size="sm" variant="outline" className="justify-self-start"
                        onClick={() => {
                          const open = window.agenta?.openExternal;
                          if (open) void open(rawUrl).catch(() => {});
                        }}>
                        {t("打开授权链接")}
                      </Button>
                    ) : (
                      <a className="justify-self-start text-xs text-info-foreground underline underline-offset-2"
                        href={rawUrl} target="_blank" rel="noreferrer noopener">{t("打开授权链接")}</a>
                    )}
                  </>
                ) : <p className="m-0 leading-relaxed">{t("授权链接无效，无法打开。")}</p>}
              </div>
            ) : null}
            {hasForm ? <div className="approval-elicitation-fields grid gap-2 pt-0.5">
              {formFields.map(renderField)}
            </div> : null}
            {showCommand ? (
              <code className="block max-w-full whitespace-pre-wrap break-words rounded-md border border-border bg-code px-2.5 py-1.5 font-mono text-xs text-foreground">
                {commandText}
              </code>
            ) : null}
          </div>
          {validationError ? (
            <p className="m-0 shrink-0 whitespace-pre-wrap break-words text-xs text-error-foreground" role="alert">{validationError}</p>
          ) : null}
          <div className="approval-actions flex shrink-0 flex-wrap items-center gap-2">
            {options.map((option) => (
              <Button
                key={option.id}
                size="sm"
                variant={
                  option.tone === "primary"
                    ? "default"
                    : option.tone === "danger"
                      ? "destructive"
                      : "outline"
                }
                className={cn(
                  option.tone === "primary"
                    ? "primary"
                    : option.tone === "danger"
                      ? "danger"
                      : "",
                )}
                disabled={disabled}
                onClick={() => decide(option.id)}
              >
                {kind !== "user_input" && option.label === "Allow" ? t("允许")
                  : kind !== "user_input" && ["Deny", "Reject"].includes(option.label) ? t("拒绝")
                  : t(option.label)}
              </Button>
            ))}
            {submitting || submitted || !online ? (
              <span className="dim text-xs text-muted-foreground" role="status">
                {t(
                  submitted
                    ? "决定已发送，等待运行时确认"
                    : submitting
                      ? "发送中"
                      : "连接恢复后可用",
                )}
              </span>
            ) : null}
            {failed ? (
              <span className="text-xs text-error-foreground" role="alert">
                {genericFailure}{errorMessage && errorMessage !== genericFailure ? ` ${errorMessage}` : ""}
              </span>
            ) : null}
          </div>
        </ComposerBanner.Content>
      </ComposerBanner.Row>
    </ComposerBanner.Root>
  );
}
