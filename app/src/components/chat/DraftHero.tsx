import { BookOpenIcon, SparklesIcon, FolderIcon } from "lucide-react";
import type { ReactNode } from "react";
import { cn } from "../../lib/cn";
import { t } from "../../lib/i18n";
import {
  formatMemoryScopeSummary,
  memoryModeLabel,
  memoryScopeLabels,
  type MemoryContextInfo,
} from "../../lib/memoryContext";

interface DraftHeroProps {
  title: string;
  subtitle?: string;
  workspaceLabel?: string;
  compact?: boolean;
  children?: ReactNode;
  className?: string;
}

export function DraftMemoryHint({ memoryContext }: { memoryContext?: MemoryContextInfo }) {
  if (!memoryContext || memoryContext.count <= 0) return null;
  const scopeSummary = formatMemoryScopeSummary(memoryContext.scopes, t);
  const title = memoryContext.items
    .map((item) => {
      const scope = t(memoryScopeLabels[item.scope]);
      const mode = item.mode ? ` · ${t(memoryModeLabel(item.mode))}` : "";
      return `[${scope}${mode}] ${item.title || item.headline}`;
    })
    .join("\n");
  return (
    <span className="draft-memory-hint" data-draft-memory-count={memoryContext.count} data-tooltip={title} data-tooltip-overflow="">
      <BookOpenIcon className="size-3 shrink-0" aria-hidden="true" />
      <span>
        {scopeSummary
          ? t("首轮将自动带入 {0} 条记忆（{1}）", memoryContext.count, scopeSummary)
          : t("首轮将自动带入 {0} 条记忆", memoryContext.count)}
      </span>
    </span>
  );
}

export function DraftHero({
  title,
  subtitle,
  workspaceLabel,
  compact = false,
  children,
  className,
}: DraftHeroProps) {
  return (
    <div
      className={cn(
        "chat-content-lane flex flex-col items-center justify-center px-4 text-center",
        compact ? "py-6 sm:py-8" : "flex-1 py-10 sm:py-14",
        className,
      )}
      data-draft-hero=""
    >
      <div className="mb-3 inline-flex size-9 items-center justify-center rounded-xl border border-border bg-card text-muted-foreground shadow-xs">
        <SparklesIcon className="size-4 text-primary" aria-hidden="true" />
      </div>
      <h2 className="w-full text-center font-normal text-2xl tracking-tight text-foreground sm:text-3xl">
        {title}
      </h2>
      {(workspaceLabel || subtitle) && (
        <div className="mt-2.5 flex flex-wrap items-center justify-center gap-2 text-xs text-muted-foreground">
          {workspaceLabel ? (
            <span className="inline-flex items-center gap-1.5 rounded-full border border-border bg-card/80 px-2.5 py-0.5 font-medium text-foreground/85">
              <FolderIcon className="size-3 text-muted-foreground" aria-hidden="true" />
              <span>{workspaceLabel}</span>
            </span>
          ) : null}
          {subtitle ? <span>{subtitle}</span> : null}
        </div>
      )}
      {children ? <div className="mt-3 flex flex-wrap items-center justify-center gap-2">{children}</div> : null}
    </div>
  );
}
