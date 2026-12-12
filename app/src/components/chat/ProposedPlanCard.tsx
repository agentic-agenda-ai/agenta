import { CheckIcon, ChevronDownIcon, ChevronUpIcon, CopyIcon } from "lucide-react";
import { memo, useEffect, useRef, useState } from "react";
import { copyTextWithFeedback } from "../../lib/clipboard";
import { cn } from "../../lib/cn";
import { t } from "../../lib/i18n";
import { useApp } from "../../state";
import { Badge } from "../t3-ui/badge";
import { Button } from "../t3-ui/button";
import { Markdown } from "../Markdown";

const MAX_COLLAPSED_LINES = 18;

export const ProposedPlanCard = memo(function ProposedPlanCard({
  text,
  onOpenFile,
}: {
  text: string;
  onOpenFile?: (path: string) => void;
}) {
  const { toast } = useApp();
  const [expanded, setExpanded] = useState(false);
  const [copied, setCopied] = useState(false);
  const bodyRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const body = bodyRef.current;
    const reveal = () => setExpanded(true);
    body?.addEventListener("beforematch", reveal);
    return () => body?.removeEventListener("beforematch", reveal);
  }, []);

  const lines = text.split(/\r\n?|\n/);
  const canCollapse = lines.length > MAX_COLLAPSED_LINES;
  const headingMatch = text.match(/^\s*#\s+(.+)$/m);
  const title = headingMatch?.[1]?.trim() || t("建议计划");

  const handleCopy = () => {
    void copyTextWithFeedback(text, toast, "已复制计划").then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1200);
    });
  };

  return (
    <section
      className="conversation-proposed-plan rounded-2xl border border-border/80 bg-card/70 p-4 sm:p-5"
      aria-label={t("建议计划")}
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-2">
          <Badge variant="secondary" size="sm" className="conversation-plan-label">
            {t("建议计划")}
          </Badge>
          <h3 className="m-0 truncate text-sm font-medium text-foreground">
            {title}
          </h3>
        </div>
        <Button
          size="xs"
          variant="ghost-muted"
          aria-label={t("复制消息全文")}
          onClick={handleCopy}
        >
          {copied ? <CheckIcon /> : <CopyIcon />}
          <span>{copied ? t("已复制") : t("复制")}</span>
        </Button>
      </div>
      <div className="mt-3">
        <div
          ref={bodyRef}
          className={cn(
            "relative",
            canCollapse && !expanded && "max-h-72 overflow-hidden",
          )}
          data-thread-find-text="true"
          data-thread-find-fold={canCollapse && !expanded ? "" : undefined}
        >
          <Markdown text={text} onOpenFile={onOpenFile} />
          {canCollapse && !expanded ? (
            <div className="pointer-events-none absolute inset-x-0 bottom-0 h-16 bg-linear-to-t from-card via-card/85 to-transparent" />
          ) : null}
        </div>
        {canCollapse ? (
          <div className="mt-2 flex justify-start">
            <Button
              size="xs"
              variant="ghost-muted"
              onClick={() => setExpanded((value) => !value)}
            >
              {expanded ? <ChevronUpIcon /> : <ChevronDownIcon />}
              <span>{expanded ? t("收起") : t("展开全部 ({0} 行)", lines.length)}</span>
            </Button>
          </div>
        ) : null}
      </div>
    </section>
  );
});
