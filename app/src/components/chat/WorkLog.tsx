import { createContext, use, useId, useState, type ComponentProps, type ReactNode } from "react";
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
import { t } from "../../lib/i18n";
import { interfaceLanguage } from "../../lib/preferences";
import { formatWorkElapsed, isCommandTool, isReadTool, type FileChange, type ToolEntry } from "../../lib/timeline";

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
  if (isReadTool(name)) {
    return <FileTextIcon className="size-3.5 text-muted-foreground" aria-hidden="true" />;
  }
  if (isCommandTool(name)) {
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

export const toolStatusLabels: Record<ToolEntry["status"], string> = {
  running: "运行中",
  completed: "已完成",
  failed: "失败",
  declined: "已拒绝",
  interrupted: "已打断",
};

export function WorkLogGroupState({
  states, turnInterrupted, showRunning,
}: {
  states: ReadonlySet<ToolEntry["status"]>;
  turnInterrupted?: boolean;
  showRunning?: boolean;
}) {
  if (turnInterrupted) return null;
  const status = states.has("failed") ? "failed"
    : states.has("declined") ? "declined"
    : showRunning && states.has("running") ? "running"
    : states.has("interrupted") ? "interrupted"
    : undefined;
  if (!status) return null;
  return (
    <span className="transcript-milestone-state" data-state={status}>
      {t(status === "failed" ? "工具调用失败" : toolStatusLabels[status])}
    </span>
  );
}

function formatToolDuration(durationMs: number) {
  const roundedMs = durationMs < 1_000 ? Math.round(durationMs) : Math.round(durationMs / 10) * 10;
  if (roundedMs >= 60_000) return formatWorkElapsed(0, roundedMs);
  const millis = roundedMs < 1_000;
  return new Intl.NumberFormat(interfaceLanguage(), {
    style: "unit",
    unit: millis ? "millisecond" : "second",
    unitDisplay: "short",
    maximumFractionDigits: millis ? 0 : 2,
  }).format(millis ? roundedMs : roundedMs / 1_000);
}

export function WorkLogToolOutcome({ entry, liveStrip }: { entry: ToolEntry; liveStrip?: boolean }) {
  const status = liveStrip && entry.status === "completed" ? undefined : t(toolStatusLabels[entry.status]);
  const exitCode = entry.exitCode !== undefined && entry.exitCode !== 0
    ? t("退出码 {0}", entry.exitCode) : undefined;
  const duration = entry.durationMs === undefined ? undefined : formatToolDuration(entry.durationMs);
  const label = [status, exitCode, duration].filter(Boolean).join(" · ");
  return label ? <span className="transcript-milestone-state tabular-nums" data-state={entry.status}>{label}</span> : null;
}

function toolOutputPreview(text: string, tail: boolean) {
  const maxChars = 1_400;
  let boundary = tail ? Math.max(0, text.length - maxChars) : maxChars;
  // Keep an astral character whole when the output limit falls inside it.
  if (/[\uD800-\uDBFF]/.test(text.charAt(boundary - 1)) && /[\uDC00-\uDFFF]/.test(text.charAt(boundary))) {
    boundary += tail ? 1 : -1;
  }
  const lines = (tail ? text.slice(boundary) : text.slice(0, boundary)).split("\n");
  const preview = (tail ? lines.slice(-12) : lines.slice(0, 12)).join("\n");
  return preview.length === text.length ? text : tail ? `…\n${preview}` : `${preview}\n…`;
}

export function WorkLogToolOutput({ text, tail = false }: { text: string; tail?: boolean }) {
  const [expanded, setExpanded] = useState(false);
  const id = useId();
  const preview = toolOutputPreview(text, tail);
  const canExpand = preview !== text;
  const showingFull = expanded || !canExpand;
  if (!text.trim()) return null;
  return (
    <>
      <pre
        id={id}
        className="transcript-tool-output"
        tabIndex={0}
        aria-label={showingFull ? t("完整工具输出") : interfaceLanguage() === "en" ? "Tool output preview" : "工具输出预览"}
      >
        {showingFull ? text : preview}
      </pre>
      {canExpand ? (
        <button type="button" className="ghost-button" aria-expanded={expanded} aria-controls={id}
          onClick={() => setExpanded((value) => !value)}>
          {t(expanded ? "收起工具输出" : "查看完整输出")}
        </button>
      ) : null}
    </>
  );
}

export function WorkLogToolRow({
  entry, label, subject, iconName = entry.name, liveStrip = false, renderChanges,
}: {
  entry: ToolEntry;
  label: string;
  subject?: string;
  iconName?: string;
  liveStrip?: boolean;
  renderChanges: (changes: FileChange[]) => ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const changes = entry.changes ?? [];
  const fullTitle = entry.command?.trim()
    ? entry.command
    : subject && (subject.length > 90 || subject.includes("\n")) ? subject : undefined;
  const input = !entry.command && entry.input != null
    ? typeof entry.input === "string" ? entry.input.trim() : JSON.stringify(entry.input, null, 2)
    : undefined;
  const readPaths = input ? undefined : entry.readPaths?.filter((path) => path !== subject).join("\n");
  const output = entry.output.trim() === changes.map(({ path }) => path).join("\n") ? "" : entry.output;
  const hasDetails = Boolean(fullTitle || entry.cwd?.trim() || input || readPaths || changes.length || output.trim());
  const compactSubject = subject?.replace(/\s+/g, " ").trim();
  const tone = entry.status === "failed" ? "error" : entry.status === "declined" ? "notice" : undefined;
  const heading = (
    <>
      <span className="transcript-milestone-icon">{workToolIcon(iconName, entry.status, tone)}</span>
      <span className={cn("transcript-milestone-label", entry.status === "running" && "live-tool-shine")} title={label}>
        {label}
      </span>
      {compactSubject ? <span className="transcript-milestone-subject" title={compactSubject}>{compactSubject}</span> : null}
      <WorkLogToolOutcome entry={entry} liveStrip={liveStrip} />
    </>
  );

  if (!hasDetails) {
    return <div className="transcript-milestone transcript-milestone-static" data-inline="" data-tone={tone}>{heading}</div>;
  }
  return (
    <details className="transcript-milestone" data-inline="" data-tone={tone} onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>
        {heading}
        <ChevronRightIcon className="transcript-milestone-chevron size-3.5" aria-hidden="true" />
      </summary>
      {open ? (
        <div className="transcript-activity-content">
          {fullTitle ? <pre className="transcript-tool-output" tabIndex={0} aria-label={entry.command ? t("命令执行") : undefined}>{fullTitle}</pre> : null}
          {entry.cwd?.trim() ? <div className="transcript-tool-cwd">{t("工作目录")} {entry.cwd}</div> : null}
          {input ? (
            <pre className="transcript-tool-output" tabIndex={0} aria-label={interfaceLanguage() === "en" ? "Tool input" : "工具输入"}>
              {input}
            </pre>
          ) : null}
          {readPaths ? <pre className="transcript-tool-output" tabIndex={0} aria-label={t("读取文件")}>{readPaths}</pre> : null}
          {changes.length ? renderChanges(changes) : null}
          <WorkLogToolOutput text={output} tail={isCommandTool(entry.name) || entry.status === "failed"} />
        </div>
      ) : null}
    </details>
  );
}

export { ChevronRightIcon };
