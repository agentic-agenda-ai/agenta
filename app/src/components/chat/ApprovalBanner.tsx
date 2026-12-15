import { AlertTriangleIcon } from "lucide-react";
import { t } from "../../lib/i18n";
import { cn } from "../../lib/cn";
import type { Session } from "../../protocol";
import { Button } from "../t3-ui/button";
import { ComposerBanner } from "./ComposerBanner";

export function ApprovalBanner({
  pending,
  requester,
  disabled,
  submitting,
  submitted,
  failed,
  online,
  onDecide,
}: {
  pending: NonNullable<Session["pendingApproval"]>;
  requester?: string;
  disabled: boolean;
  submitting: boolean;
  submitted: boolean;
  failed: boolean;
  online: boolean;
  onDecide: (decision: string) => void;
}) {
  const title = requester ? `${requester} · ${pending.title}` : pending.title;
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
            {pending.detail ? <p className="m-0 leading-relaxed">{pending.detail}</p> : null}
            {pending.command ? (
              <code className="block max-w-full overflow-x-auto whitespace-pre-wrap break-all rounded-md border border-border bg-code px-2.5 py-1.5 font-mono text-xs text-foreground">
                {pending.command}
              </code>
            ) : null}
          </div>
          <div className="approval-actions mt-1 flex shrink-0 flex-wrap items-center gap-2">
            {pending.options.map((option) => (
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
                onClick={() => onDecide(option.id)}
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
                {t("无法提交审批决定，请重试。")}
              </span>
            ) : null}
          </div>
        </ComposerBanner.Content>
      </ComposerBanner.Row>
    </ComposerBanner.Root>
  );
}
