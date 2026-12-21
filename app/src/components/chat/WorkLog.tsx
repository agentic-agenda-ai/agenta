import { createContext, use, useId, useLayoutEffect, useRef, useState, type ComponentProps, type ReactNode } from "react";
import {
  BrainIcon,
  CheckIcon,
  ChevronRightIcon,
  CopyIcon,
  FilePenLineIcon,
  FileTextIcon,
  GlobeIcon,
  HammerIcon,
  SearchIcon,
  TerminalIcon,
  WrenchIcon,
  AlertCircleIcon,
  ListTodoIcon,
  UsersRoundIcon,
  ListChecksIcon,
  MessageSquarePlusIcon,
  ClipboardCheckIcon,
} from "lucide-react";
import { cn } from "../../lib/cn";
import { t } from "../../lib/i18n";
import { interfaceLanguage } from "../../lib/preferences";
import {
  agentaOutcomeLabels, formatWorkElapsed, isCommandTool, isReadTool, longRunningCommandLabel,
  type FileChange, type ToolEntry,
} from "../../lib/timeline";
import { useWorkClock } from "./WorkLogToolClock";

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

const delegationIcons = new Map([
  ["agenta/delegate", UsersRoundIcon],
  ["agenta/check_delegations", ListChecksIcon],
  ["agenta/steer_delegation", MessageSquarePlusIcon],
  ["agenta/accept_delegation", ClipboardCheckIcon],
]);

export function workToolIcon(name: string, status?: string, tone?: "error" | "notice"): ReactNode {
  if (status === "failed" || tone === "error") {
    return <AlertCircleIcon className="size-3.5 text-error-foreground" aria-hidden="true" />;
  }
  const DelegationIcon = delegationIcons.get(name);
  if (DelegationIcon) return <DelegationIcon className="size-3.5 text-muted-foreground" aria-hidden="true" />;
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
  states, turnInterrupted, showRunning, runningCommand,
}: {
  states: ReadonlySet<ToolEntry["status"]>;
  turnInterrupted?: boolean;
  showRunning?: boolean;
  runningCommand?: string;
}) {
  if (turnInterrupted) return null;
  const status = states.has("failed") ? "failed"
    : states.has("declined") ? "declined"
    : showRunning && states.has("running") ? "running"
    : states.has("interrupted") ? "interrupted"
    : undefined;
  const command = runningCommand ? (
    <span className="transcript-milestone-state tabular-nums" data-state="running">{runningCommand}</span>
  ) : null;
  if (!status) return command;
  if (status === "running" && command) return command;
  return (
    <>
      <span className="transcript-milestone-state" data-state={status}>
        {t(status === "failed" ? "工具调用失败" : toolStatusLabels[status])}
      </span>
      {command}
    </>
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

export const WorkLogToolContext = createContext<{
  copy: (text: string) => void;
  active: boolean;
} | undefined>(undefined);

export function WorkLogToolOutcome({ entry, liveStrip, showAction = true }: {
  entry: ToolEntry;
  liveStrip?: boolean;
  showAction?: boolean;
}) {
  const active = use(WorkLogToolContext)?.active ?? liveStrip;
  const outcome = entry.status === "completed" ? entry.agenta?.outcome : undefined;
  const status = outcome ? t(agentaOutcomeLabels[outcome])
    : liveStrip && entry.status === "completed" ? undefined
    : entry.agenta && entry.status === "completed" ? t("调用完成") : t(toolStatusLabels[entry.status]);
  const exitCode = entry.exitCode !== undefined && entry.exitCode !== 0
    ? t("退出码 {0}", entry.exitCode) : undefined;
  // Historical rows keep their original display. Only a live command past the
  // watchdog window replaces the generic running state with its duration.
  const runningCommand = entry.status === "running" && isCommandTool(entry.name);
  const entryStartedAt = entry.status === "running" ? Date.parse(entry.at) : NaN;
  const liveStartedAt = active && Number.isFinite(entryStartedAt) ? entryStartedAt : NaN;
  const now = useWorkClock(Number.isFinite(liveStartedAt) ? liveStartedAt : undefined);
  const longRunning = active && runningCommand && Number.isFinite(entryStartedAt)
    ? longRunningCommandLabel(entry, now) : undefined;
  const duration = longRunning ?? (entry.durationMs !== undefined ? formatToolDuration(entry.durationMs)
    : liveStartedAt <= now ? formatWorkElapsed(liveStartedAt, now) : undefined);
  // The execution log renders the raw MCP name separately from this outcome.
  const action = showAction && entry.agenta && t(entry.agenta.label);
  const label = longRunning
    ? [action, longRunning, exitCode].filter(Boolean).join(" · ")
    : [action, status, exitCode, duration].filter(Boolean).join(" · ");
  return label ? <span className="transcript-milestone-state tabular-nums" data-state={outcome ?? entry.status}>{label}</span> : null;
}

function ToolTextBlock({ text, copyLabel, children }: { text: string; copyLabel: string; children: ReactNode }) {
  const copy = use(WorkLogToolContext)?.copy;
  if (!copy) return children;
  return (
    <div className="work-tool-block">
      {children}
      <button type="button" className="transcript-action work-tool-copy"
        aria-label={copyLabel} data-tooltip={copyLabel} onClick={() => copy(text)}>
        <CopyIcon aria-hidden="true" size={14} />
      </button>
    </div>
  );
}

export function WorkLogToolInput({ text, command = false }: { text: string; command?: boolean }) {
  return (
    <ToolTextBlock text={text} copyLabel={t(command ? "复制命令" : "复制工具输入")}>
      <pre className="transcript-tool-output" tabIndex={0} aria-label={t(command ? "命令执行" : "工具输入")}>
        {text}
      </pre>
    </ToolTextBlock>
  );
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
  const outputRef = useRef<HTMLPreElement>(null);
  const id = useId();
  const preview = toolOutputPreview(text, tail);
  const canExpand = preview !== text;
  const showingFull = expanded || !canExpand;
  useLayoutEffect(() => {
    if (expanded && outputRef.current) outputRef.current.scrollTop = 0;
  }, [expanded]);
  useLayoutEffect(() => {
    // A single wide line can wrap beyond the preview height on narrow panes.
    const output = outputRef.current;
    if (output && !expanded && tail) output.scrollTop = output.scrollHeight;
  }, [expanded, tail, preview]);
  if (!text.trim()) return null;
  return (
    <>
      <ToolTextBlock text={text} copyLabel={t("复制完整输出")}>
        <pre
          id={id}
          ref={outputRef}
          className="transcript-tool-output"
          tabIndex={0}
          aria-label={t(showingFull ? "完整工具输出" : "工具输出预览")}
        >
          {showingFull ? text : preview}
        </pre>
      </ToolTextBlock>
      {canExpand ? (
        <button type="button" className="ghost-button work-tool-expand" aria-expanded={expanded} aria-controls={id}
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
  if (entry.agenta) {
    label = t(entry.agenta.label);
    subject = entry.title;
  }
  const fullTitle = subject && (subject.length > 90 || subject.includes("\n")) ? subject : undefined;
  const hasInput = !entry.command && entry.input != null && (typeof entry.input !== "string" || !!entry.input.trim());
  const input = open && hasInput
    ? typeof entry.input === "string" ? entry.input : JSON.stringify(entry.input, null, 2)
    : undefined;
  const readPaths = entry.readPaths?.filter((path) => !changes.some((change) => change.path === path));
  const hasDetails = Boolean(entry.command || fullTitle || entry.cwd?.trim() || hasInput ||
    readPaths?.length || changes.length || entry.output.trim());
  const compactSubject = subject?.replace(/\s+/g, " ").trim();
  const tone = entry.status === "failed" ? "error"
    : entry.status === "declined" || entry.agenta?.outcome === "paused" ? "notice" : undefined;
  const heading = (
    <>
      <span className="transcript-milestone-icon">{workToolIcon(iconName, entry.status, tone)}</span>
      <span className={cn("transcript-milestone-label", entry.status === "running" && "live-tool-shine")} data-tooltip={label}>
        {label}
      </span>
      {compactSubject ? <span className="transcript-milestone-subject" data-tooltip={compactSubject} data-tooltip-overflow="">{compactSubject}</span> : null}
      <WorkLogToolOutcome entry={entry} liveStrip={liveStrip} showAction={false} />
    </>
  );

  if (!hasDetails) {
    return <div className="transcript-milestone transcript-milestone-static work-tool" data-inline="" data-tone={tone}>{heading}</div>;
  }
  const output = open && changes.length && entry.output.trim() === changes.map(({ path }) => path).join("\n")
    ? "" : entry.output;
  return (
    <details className="transcript-milestone work-tool" data-inline="" data-tone={tone} onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>
        {heading}
        <ChevronRightIcon className="transcript-milestone-chevron size-3.5" aria-hidden="true" />
      </summary>
      {open ? (
        <div className="transcript-activity-content">
          {entry.command ? <WorkLogToolInput text={entry.command} command /> : fullTitle ? (
            <pre className="transcript-tool-output" tabIndex={0}>{fullTitle}</pre>
          ) : null}
          {entry.cwd?.trim() ? <div className="transcript-tool-cwd">{t("工作目录")} {entry.cwd}</div> : null}
          {input && entry.agenta ? <div className="work-tool-caption">{t("工具输入")}</div> : null}
          {input ? <WorkLogToolInput text={input} /> : null}
          {readPaths?.length ? renderChanges(readPaths.map((path) => ({ path }))) : null}
          {changes.length ? renderChanges(changes) : null}
          {output.trim() && entry.agenta ? <div className="work-tool-caption">{t("工具回执")}</div> : null}
          <WorkLogToolOutput text={output} tail={isCommandTool(entry.name) || entry.status === "failed"} />
        </div>
      ) : null}
    </details>
  );
}

export { ChevronRightIcon };
