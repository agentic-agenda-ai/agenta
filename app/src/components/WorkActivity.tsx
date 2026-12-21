import { useEffect, useState } from "react";
import { BellIcon, Clock3Icon } from "lucide-react";
import { clockTime, dateTime, dueLabel, relativeTime } from "../lib/format";
import { t } from "../lib/i18n";
import { syncElementAnimations } from "../lib/visibleAnimation";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "./t3-ui/menu";
import "./work-activity.css";

export type WorkActivityKind = "results" | "running" | "followup";

export type WorkActivityItem = {
  id: string;
  title: string;
  context: string;
  time: string;
  todoId?: string;
  sessionId?: string;
};

const categories: ReadonlyArray<{ kind: WorkActivityKind; label: string }> = [
  { kind: "results", label: "新结果" },
  { kind: "followup", label: "定时跟进" },
  { kind: "running", label: "执行中" },
];

export function formatFollowupEta(iso: string, nowMs: number): string {
  const target = Date.parse(iso);
  if (!Number.isFinite(target)) return t("定时跟进");
  const diff = target - nowMs;
  if (diff <= 0) return t("即将跟进");
  if (diff < 60_000) return t("1分钟内");
  if (diff < 3_600_000) return t("{0}分钟后", Math.max(1, Math.round(diff / 60_000)));
  const targetDate = new Date(target);
  const nowDate = new Date(nowMs);
  const sameDay =
    targetDate.getFullYear() === nowDate.getFullYear() &&
    targetDate.getMonth() === nowDate.getMonth() &&
    targetDate.getDate() === nowDate.getDate();
  return sameDay ? clockTime(iso) : dueLabel(iso);
}

function TriggerIndicator({ kind }: {
  kind: Exclude<WorkActivityKind, "running">;
}) {
  if (kind === "results") {
    return (
      <span className="work-activity-icon-wrap" aria-hidden="true">
        <BellIcon size={14} strokeWidth={1.85} />
        <span className="work-activity-pip" />
      </span>
    );
  }
  return (
    <span className="work-activity-icon-wrap" aria-hidden="true">
      <Clock3Icon size={14} strokeWidth={1.85} />
    </span>
  );
}

function ActivityIndicator({ kind, className, sync = false }: {
  kind: WorkActivityKind;
  className?: string;
  sync?: boolean;
}) {
  if (kind === "running") {
    return (
      <span
        ref={sync ? syncElementAnimations : undefined}
        className={className ? `running-spinner ${className}` : "running-spinner work-activity-spinner"}
        aria-hidden="true"
      />
    );
  }
  if (kind === "results") {
    return (
      <span
        className={className ? `work-activity-dot ${className}` : "work-activity-dot"}
        aria-hidden="true"
      />
    );
  }
  return <Clock3Icon className={className} size={13} strokeWidth={1.9} aria-hidden="true" />;
}

export function WorkActivity({ entries, onSelect, replyLabel, onDismissReply }: {
  replyLabel?: string;
  onDismissReply: () => void;
  entries: Record<WorkActivityKind, WorkActivityItem[]>;
  onSelect: (item: WorkActivityItem, kind: WorkActivityKind) => void;
}) {
  const hasFollowup = entries.followup.length > 0;
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    setNowMs(Date.now());
    if (!hasFollowup) return;
    const timer = window.setInterval(() => setNowMs(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, [hasFollowup]);

  const runningCount = entries.running.length;
  const resultsCount = entries.results.length;
  const followupCount = entries.followup.length;
  const alertTotal = resultsCount + followupCount;
  const activeCategories = categories.filter(({ kind }) => entries[kind].length > 0);
  if (alertTotal === 0 || activeCategories.length === 0) return null;

  const primaryKind: Exclude<WorkActivityKind, "running"> =
    resultsCount > 0 ? "results" : "followup";
  const countLabel = alertTotal > 99 ? "99+" : String(alertTotal);
  const summaryParts = activeCategories.map(({ kind, label }) => {
    const items = entries[kind];
    if (kind === "followup" && items[0]) {
      return `${t(label)} ${items.length} (${formatFollowupEta(items[0].time, nowMs)})`;
    }
    return `${t(label)} ${items.length}`;
  });
  const lead = entries[primaryKind][0];
  const ariaLabel = `${t("工作活动")} · ${summaryParts.join(" · ")}`;
  const tooltip = lead ? `${summaryParts.join(" · ")} — ${lead.title}` : summaryParts.join(" · ");

  return (
    <div className="work-activity" role="group" aria-label={t("工作活动")}>
      <Menu modal={false} onOpenChange={() => onDismissReply()}>
        <MenuTrigger
          type="button"
          className="work-activity-trigger"
          data-activity-trigger=""
          data-activity-primary={primaryKind}
          data-activity-running={runningCount}
          data-activity-results={resultsCount}
          data-activity-followup={followupCount}
          data-activity-total={alertTotal}
          aria-label={ariaLabel}
          data-tooltip={tooltip}
        >
          {replyLabel && resultsCount > 0 && (
            <span className="work-activity-reply" role="status" aria-atomic="true">
              <span dir="auto">{replyLabel}</span>
              {t("有新回复")}
            </span>
          )}
          <TriggerIndicator kind={primaryKind} />
          <span className="work-activity-count">{countLabel}</span>
        </MenuTrigger>
        <MenuPopup
          className="work-activity-popup"
          align="end"
          sideOffset={6}
          aria-label={t("工作活动")}
          data-activity-panel="all"
        >
          {activeCategories.map(({ kind, label }) => {
            const items = entries[kind];
            const sectionCountLabel = items.length > 99 ? "99+" : String(items.length);
            return (
              <div key={kind} className="work-activity-section" data-activity-panel={kind}>
                <div className="work-activity-popup-head" aria-hidden="true">
                  <ActivityIndicator kind={kind} sync={kind === "running"} />
                  <span className="work-activity-popup-title">{t(label)}</span>
                  <span className="work-activity-popup-total">{sectionCountLabel}</span>
                </div>
                <WorkActivityRows items={items} kind={kind} onSelect={onSelect} />
              </div>
            );
          })}
        </MenuPopup>
      </Menu>
    </div>
  );
}

function WorkActivityRows({ items, kind, onSelect }: {
  items: WorkActivityItem[];
  kind: WorkActivityKind;
  onSelect: (item: WorkActivityItem, kind: WorkActivityKind) => void;
}) {
  if (items.length === 0) return <MenuItem className="work-activity-empty" disabled>{t("暂无活动")}</MenuItem>;

  return items.map((item) => {
    const absoluteTime = dateTime(item.time);
    return (
      <MenuItem
        key={item.id}
        className="work-activity-row"
        data-activity-item={item.id}
        label={item.title}
        onClick={() => onSelect(item, kind)}
      >
        <span className="work-activity-row-indicator" aria-hidden="true">
          <ActivityIndicator kind={kind} sync={kind === "running"} />
        </span>
        <span className="work-activity-row-copy">
          <span className="work-activity-title" data-tooltip={item.title} data-tooltip-overflow="">{item.title}</span>
          {item.context && (
            <span className="work-activity-context" data-tooltip={item.context} data-tooltip-overflow="">{item.context}</span>
          )}
        </span>
        <time className="work-activity-time" dateTime={item.time} data-tooltip={absoluteTime}>
          {kind === "followup" ? `${dueLabel(item.time)} ${clockTime(item.time)}` : relativeTime(item.time)}
        </time>
      </MenuItem>
    );
  });
}
