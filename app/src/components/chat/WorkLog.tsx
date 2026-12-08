import { createContext, use, useId, type ComponentProps, type ReactNode } from "react";
import {
  BrainIcon,
  CheckIcon,
  ChevronRightIcon,
  FilePenLineIcon,
  FileTextIcon,
  GlobeIcon,
  HammerIcon,
  SearchIcon,
  TerminalIcon,
  WrenchIcon,
  AlertCircleIcon,
  ListTodoIcon,
} from "lucide-react";
import { cn } from "../../lib/cn";

const GroupedRows = createContext(false);

export function WorkLogBlock({
  layout = "standalone",
  continues = false,
  children,
}: {
  layout?: "standalone" | "group-header" | "group-content";
  continues?: boolean | undefined;
  children: ReactNode;
}) {
  return (
    <div
      className={
        continues || layout === "group-header"
          ? "pb-0"
          : layout === "group-content"
            ? "pb-1"
            : "pb-2"
      }
    >
      {children}
    </div>
  );
}

export function WorkLogList({ children }: { children: ReactNode }) {
  return (
    <GroupedRows value>
      <div className="flex min-w-0 flex-col gap-0.5">{children}</div>
    </GroupedRows>
  );
}

export function workToolIcon(name: string, status?: string, tone?: "error" | "notice"): ReactNode {
  if (status === "failed" || tone === "error") {
    return <AlertCircleIcon className="size-3.5 text-error-foreground" aria-hidden="true" />;
  }
  if (name === "rollup") {
    return <HammerIcon className="size-3.5 text-muted-foreground" aria-hidden="true" />;
  }
  if (name === "read" || name === "files/read" || /^(?:read|view)_?file$/i.test(name)) {
    return <FileTextIcon className="size-3.5 text-muted-foreground" aria-hidden="true" />;
  }
  if (name === "bash" || name === "command" || name === "exec") {
    return <TerminalIcon className="size-3.5 text-muted-foreground" aria-hidden="true" />;
  }
  if (name === "web_search" || name === "search" || name === "grep" || name === "glob") {
    return name === "web_search" ? (
      <GlobeIcon className="size-3.5 text-muted-foreground" aria-hidden="true" />
    ) : (
      <SearchIcon className="size-3.5 text-muted-foreground" aria-hidden="true" />
    );
  }
  if (name === "file" || name === "edit" || name === "write" || name === "apply_patch") {
    return <FilePenLineIcon className="size-3.5 text-muted-foreground" aria-hidden="true" />;
  }
  if (name === "reasoning") {
    return <BrainIcon className="size-3.5 text-muted-foreground" aria-hidden="true" />;
  }
  if (name === "plan") {
    return <ListTodoIcon className="size-3.5 text-muted-foreground" aria-hidden="true" />;
  }
  if (name === "approval") {
    return <CheckIcon className="size-3.5 text-success-foreground" aria-hidden="true" />;
  }
  return <WrenchIcon className="size-3.5 text-muted-foreground" aria-hidden="true" />;
}

export function WorkLogLine({
  icon,
  label,
  trailing,
  wrapLabel = false,
  className,
  ...lineProps
}: {
  icon?: ReactNode;
  label: ReactNode;
  trailing?: ReactNode;
  wrapLabel?: boolean;
} & Omit<ComponentProps<"div">, "children">) {
  return (
    <div
      {...lineProps}
      className={cn(
        "flex min-h-6 min-w-0 gap-1.5 text-xs leading-relaxed select-none",
        wrapLabel ? "items-start" : "items-center",
        className,
      )}
    >
      <div className="flex min-w-0 flex-1 items-center gap-1.5">
        {icon ? (
          <span className="inline-flex size-5 shrink-0 items-center justify-center">{icon}</span>
        ) : null}
        <div
          className={cn(
            "min-w-0 flex-1 text-secondary-label",
            !wrapLabel && "truncate [&_*]:whitespace-nowrap",
          )}
        >
          {label}
        </div>
      </div>
      {trailing}
    </div>
  );
}

export function WorkLogRow({
  icon,
  label,
  trailing,
  wrapLabel = false,
  children,
  className,
  ...rowProps
}: {
  icon?: ReactNode;
  label: ReactNode;
  trailing?: ReactNode;
  wrapLabel?: boolean;
  children?: ReactNode;
} & ComponentProps<"div">) {
  const grouped = use(GroupedRows);
  const detailsId = useId();
  return (
    <div
      {...rowProps}
      className={cn(
        "group/timeline-row relative w-full min-w-0 rounded-md px-1 text-left transition-colors",
        grouped ? "py-0" : "py-0.5",
        className,
      )}
    >
      <WorkLogLine icon={icon} label={label} trailing={trailing} wrapLabel={wrapLabel} />
      {children ? <div id={detailsId}>{children}</div> : null}
    </div>
  );
}

export { ChevronRightIcon };
