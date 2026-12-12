import { CirclePlayIcon, Clock3Icon, InboxIcon } from "lucide-react";
import { clockTime, dateTime, dueLabel, relativeTime } from "../lib/format";
import { t } from "../lib/i18n";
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

const categories = [
  { kind: "results", label: "新结果", Icon: InboxIcon },
  { kind: "running", label: "执行中", Icon: CirclePlayIcon },
  { kind: "followup", label: "定时跟进", Icon: Clock3Icon },
] as const;

export function WorkActivity({ entries, onSelect }: {
  entries: Record<WorkActivityKind, WorkActivityItem[]>;
  onSelect: (item: WorkActivityItem, kind: WorkActivityKind) => void;
}) {
  if (categories.every(({ kind }) => entries[kind].length === 0)) return null;

  return (
    <div className="work-activity" role="group" aria-label={t("工作活动")}>
      {categories.map(({ kind, label, Icon }) => {
        const items = entries[kind];
        const count = items.length;
        const name = t(label);
        return (
          <Menu key={kind} modal={false}>
            <MenuTrigger
              type="button"
              className="work-activity-trigger"
              data-activity-kind={kind}
              data-activity-count={count}
              aria-label={`${name} ${count}`}
              title={name}
            >
              <Icon size={13} strokeWidth={1.75} aria-hidden="true" />
              <span className="work-activity-label">{name}</span>
              <span className="work-activity-count">{count > 99 ? "99+" : count}</span>
            </MenuTrigger>
            <MenuPopup
              className="work-activity-popup"
              sideOffset={8}
              aria-label={name}
              data-activity-panel={kind}
            >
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
