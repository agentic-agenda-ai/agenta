import { SparklesIcon, FolderIcon } from "lucide-react";
import type { ReactNode } from "react";
import { cn } from "../../lib/cn";

interface DraftHeroProps {
  title: string;
  subtitle?: string;
  workspaceLabel?: string;
  compact?: boolean;
  children?: ReactNode;
  className?: string;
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
