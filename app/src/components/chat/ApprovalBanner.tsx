import { AlertTriangleIcon } from "lucide-react";
import { useId, useState } from "react";
import { t } from "../../lib/i18n";
import { cn } from "../../lib/cn";
import type { ElicitationField, Session } from "../../protocol";
import { Button } from "../t3-ui/button";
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
  onDecide: (decision: string, content?: Record<string, unknown>) => void;
}) {
  const elicitation = pending.kind === "elicitation" ? pending.elicitation : null;
  const formFields = elicitation?.mode === "form" ? elicitation.fields ?? [] : [];
  const hasForm = formFields.length > 0;
  const [values, setValues] = useState<FormValues>(() => initialFormValues(formFields));
  const [validationError, setValidationError] = useState<string>();
  const baseId = useId();

  const serverName = elicitation?.serverName?.trim();
  const pendingTitle = pending.title?.trim() ?? "";
  const baseTitle = serverName && !pendingTitle.includes(serverName)
    ? `${serverName} · ${pendingTitle}` : pendingTitle;
  const title = requester && baseTitle ? `${requester} · ${baseTitle}` : baseTitle || requester || "";
  const detail = pending.detail?.trim() ?? "";
  const unsupportedReason = elicitation?.unsupportedReason?.trim() ?? "";
  const showReason = elicitation?.mode === "unsupported" && Boolean(unsupportedReason);
  const showDetail = elicitation?.mode === "unsupported"
    ? !showReason && Boolean(detail)
    : Boolean(detail);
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
            {(field.options ?? []).map((option) => <label key={option.value}
              className="flex items-center gap-2 text-xs text-foreground">
              <input type="checkbox" name={field.name} value={option.value}
                checked={selected.includes(option.value)} disabled={disabled}
                onChange={(event) => updateValue(field.name, event.currentTarget.checked
                  ? [...selected, option.value]
                  : selected.filter((item) => item !== option.value))} />
              <span>{option.label}</span>
            </label>)}
          </div>
          {description}
        </fieldset>;
      }
      case "single_select": {
        const current = typeof value === "string" ? value : "";
        const hasDefault = typeof field.defaultValue === "string" && field.defaultValue !== "";
        return <div key={field.name} className="grid gap-1">
          {label}
          <select id={id} name={field.name} className={fieldInputClass} value={current}
            disabled={disabled} onChange={(event) => updateValue(field.name, event.currentTarget.value)}>
            {!hasDefault ? <option value="">{t("请选择…")}</option> : null}
            {(field.options ?? []).map((option) => <option key={option.value} value={option.value}>
              {option.label}
            </option>)}
          </select>
          {description}
        </div>;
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
      variant="warning"
      density="spacious"
      className="approval-card chat-content-lane"
      role="region"
      aria-label={title}
    >
      <ComposerBanner.Row layout="approval" className="flex-[0_1_auto] min-h-0 overflow-hidden">
        <ComposerBanner.Icon>
          <AlertTriangleIcon className="size-4 text-warning" aria-hidden="true" />
        </ComposerBanner.Icon>
        <ComposerBanner.Content className="flex-col items-start gap-1 self-stretch min-h-0 max-h-full overflow-hidden">
          <h3 className="m-0 shrink-0 text-sm font-medium text-foreground">{title}</h3>
          <div className="todo-approval-detail w-full min-h-0 flex-[0_1_auto] overflow-y-auto overscroll-contain text-xs text-muted-foreground space-y-1.5">
            {showReason ? <p className="m-0 leading-relaxed">{unsupportedReason}</p> : null}
            {showDetail ? <p className="m-0 leading-relaxed">{detail}</p> : null}
            {elicitation?.mode === "url" ? (
              <div className="grid gap-1.5">
                {safeUrl ? (
                  <>
                    <code className="block max-w-full overflow-x-auto whitespace-pre-wrap break-all rounded-md border border-border bg-code px-2.5 py-1.5 font-mono text-xs text-foreground"
                      title={safeUrl}>{safeUrl}</code>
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
            {pending.command ? (
              <code className="block max-w-full overflow-x-auto whitespace-pre-wrap break-all rounded-md border border-border bg-code px-2.5 py-1.5 font-mono text-xs text-foreground">
                {pending.command}
              </code>
            ) : null}
          </div>
          {validationError ? (
            <p className="m-0 shrink-0 text-xs text-error-foreground" role="alert">{validationError}</p>
          ) : null}
          <div className="approval-actions mt-1 flex shrink-0 flex-wrap items-center gap-2">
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
                {pending.kind !== "user_input" && option.label === "Allow" ? t("允许")
                  : pending.kind !== "user_input" && ["Deny", "Reject"].includes(option.label) ? t("拒绝")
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
