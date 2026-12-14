import { useEffect, useState } from "react";
import { Clock3Icon } from "lucide-react";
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
  { kind: "running", label: "执行中" },
  { kind: "results", label: "新结果" },
  { kind: "followup", label: "定时跟进" },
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
  return <Clock3Icon className={className} size={12} strokeWidth={1.9} aria-hidden="true" />;
}

function triggerTitle(kind: WorkActivityKind, name: string, items: readonly WorkActivityItem[]): string {
  const lead = items[0];
  if (kind === "followup") return `${name} · ${lead.title} · ${dateTime(lead.time)}`;
  return items.length === 1 ? `${name} · ${lead.title}` : `${name} (${items.length}) · ${lead.title}`;
}

export function WorkActivity({ entries, onSelect }: {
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

  const activeCategories = categories.filter(({ kind }) => entries[kind].length > 0);
  if (activeCategories.length === 0) return null;

  return (
    <div className="work-activity" role="group" aria-label={t("工作活动")}>
      {activeCategories.map(({ kind, label }) => {
        const items = entries[kind];
        const count = items.length;
        const name = t(label);
        const single = count === 1 ? "" : undefined;
        const countLabel = count > 99 ? "99+" : String(count);
        return (
          <Menu key={kind} modal={false}>
            <MenuTrigger
              type="button"
              className="work-activity-trigger"
              data-activity-kind={kind}
              data-activity-count={count}
              aria-label={`${name} ${count}`}
              title={triggerTitle(kind, name, items)}
            >
              <ActivityIndicator kind={kind} sync={kind === "running"} />
              {kind === "running" ? (
                <span className="work-activity-preview">{items[0].title}</span>
              ) : kind === "results" ? (
                <>
                  <span className="work-activity-label">{name}</span>
                  {count === 1 ? (
                    <>
                      <span className="work-activity-sep" aria-hidden="true">·</span>
                      <span className="work-activity-preview">{items[0].title}</span>
                    </>
                  ) : null}
                </>
              ) : (
                <span className="work-activity-eta">{formatFollowupEta(items[0].time, nowMs)}</span>
              )}
              <span className="work-activity-count" data-single={single}>{countLabel}</span>
            </MenuTrigger>
            <MenuPopup
              className="work-activity-popup"
              sideOffset={8}
              aria-label={name}
              data-activity-panel={kind}
            >
              <div className="work-activity-popup-head" aria-hidden="true">
                <ActivityIndicator kind={kind} sync={kind === "running"} />
                <span className="work-activity-popup-title">{name}</span>
                <span className="work-activity-popup-total">{countLabel}</span>
              </div>
              <WorkActivityRows items={items} kind={kind} onSelect={onSelect} />
            </MenuPopup>
          </Menu>
        );
      })}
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
          <span className="work-activity-title" title={item.title}>{item.title}</span>
          {item.context && (
            <span className="work-activity-context" title={item.context}>{item.context}</span>
          )}
        </span>
        <time className="work-activity-time" dateTime={item.time} title={absoluteTime}>
          {kind === "followup" ? `${dueLabel(item.time)} ${clockTime(item.time)}` : relativeTime(item.time)}
        </time>
      </MenuItem>
    );
  });
}
