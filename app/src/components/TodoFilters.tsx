import { CalendarDays, Clock3, Flag, X } from "lucide-react";
import { t } from "../lib/i18n";
import { activeAgents, activeGroups, agentOptionLabel, groupOptionLabel } from "../lib/entityLifecycle";
import type { Bootstrap, Todo } from "../protocol";
import type { TodoSort } from "../lib/todoAgenda";
import type { TodoFilters as Filters, TodoShortcut } from "../types";
import { todoStatusLabel } from "../lib/format";
import { emptyTodoFilters, temporaryWorkspaceId, todoStages } from "../lib/todos";
import { AllItemsIcon, AgentBadge, GroupBadge, UnsetIcon, WorkspaceBadge } from "./choiceIcons";
import { ChoiceSelect } from "./ChoiceControls";
import { TodoStageIcon } from "./TodoList";

export function TodoFilters({
  bootstrap,
  filters,
  scope,
  candidates,
  resultCount,
  showStatus = true,
  showDue = true,
  sort,
  onChange,
  onSort,
}: {
  bootstrap: Bootstrap;
  filters: Filters;
  scope: TodoShortcut | null;
  candidates: Todo[];
  resultCount: number;
  showStatus?: boolean;
  showDue?: boolean;
  sort?: TodoSort;
  onChange: (filters: Filters) => void;
  onSort?: (sort: TodoSort) => void;
}) {
  const tags = [...new Set([...candidates.flatMap((todo) => todo.tags), filters.tag].filter(Boolean))]
    .sort((a, b) => a.localeCompare(b));
  const statuses = candidates.some((todo) => todo.status === "archived")
    ? [...todoStages, "archived" as const] : todoStages;
  const projectNavigation = bootstrap?.projects !== undefined;
  const groupOptions = activeGroups(bootstrap.groups);
  const agentOptions = activeAgents(bootstrap.agents);
  const selectedFilterAgentId = filters.groupId.startsWith("agent:") ? filters.groupId.slice(6) : undefined;
  const selectedFilterAgent = selectedFilterAgentId
    ? bootstrap.agents.find((agent) => agent.id === selectedFilterAgentId) : undefined;
  const selectedFilterGroup = !selectedFilterAgentId
    ? bootstrap.groups.find((group) => group.id === filters.groupId) : undefined;
  const selectedFilterArchived = Boolean(filters.groupId) && (
    selectedFilterAgentId ? !selectedFilterAgent || selectedFilterAgent.archived
      : !selectedFilterGroup || selectedFilterGroup.archived);
  const showWorkspaceFilter = scope?.kind !== "workspace" && (bootstrap.workspaces.length > 0 || Boolean(filters.workspaceId));
  const showAssigneeFilter = scope?.kind !== "group" && scope?.kind !== "agent" &&
    (groupOptions.length > 0 || agentOptions.length > 0 || Boolean(filters.groupId));
  const assigneeLabel = t(agentOptions.length > 0 ? "执行者" : "小组");
  const splitAssigneeSections = groupOptions.length > 0 && agentOptions.length > 0;
  const hasActiveFilters = Object.values(filters).some(Boolean);

  return (
    <div className="todo-filters" role="group" aria-label={t("筛选")}>
      {showStatus ? <ChoiceSelect
        className="todo-filter-choice"
        emptyLabel={t("阶段")}
        aria-label={t("阶段")}
        value={filters.status}
        options={[
          { value: "", label: t("全部阶段"), icon: <AllItemsIcon /> },
          ...statuses.map((status) => ({
            value: status, label: t(todoStatusLabel[status]), icon: <TodoStageIcon status={status} />,
          })),
        ]}
        onChange={(status) => onChange({ ...filters, status })}
      /> : null}
      {showWorkspaceFilter ? (
        <ChoiceSelect
          className="todo-filter-choice"
          emptyLabel={t(projectNavigation ? "执行目录" : "工作区")}
          aria-label={t(projectNavigation ? "执行目录" : "工作区")}
          value={filters.workspaceId}
          options={[
            { value: "", label: t(projectNavigation ? "所有执行目录" : "所有工作区"), icon: <AllItemsIcon /> },
            { value: temporaryWorkspaceId, label: t("临时工作区"), icon: <UnsetIcon /> },
            ...bootstrap.workspaces.map((entry) => ({
              value: entry.id,
              label: entry.name,
              icon: <WorkspaceBadge name={entry.name} />,
            })),
          ]}
          onChange={(workspaceId) => onChange({ ...filters, workspaceId })}
        />
      ) : null}
      {showAssigneeFilter ? (
        <ChoiceSelect
          className="todo-filter-choice"
          emptyLabel={assigneeLabel}
          aria-label={assigneeLabel}
          value={filters.groupId}
          options={[
            {
              value: "",
              label: agentOptions.length > 0 ? t("全部执行者") : t("所有小组"),
              icon: <AllItemsIcon />,
            },
            ...(selectedFilterArchived
              ? [{
                  value: filters.groupId,
                  label: selectedFilterAgentId
                    ? (selectedFilterAgent ? agentOptionLabel(selectedFilterAgent) : t("当前 Agent 不可用"))
                    : (selectedFilterGroup ? groupOptionLabel(selectedFilterGroup) : t("当前小组不可用")),
                  disabled: true,
                }]
              : []),
            ...groupOptions.map((entry) => ({
              value: entry.id,
              label: entry.name,
              icon: <GroupBadge emoji={entry.emoji} />,
              ...(splitAssigneeSections ? { section: t("小组") } : {}),
            })),
            ...agentOptions.map((agent) => ({
              value: `agent:${agent.id}`,
              label: agent.name,
              icon: <AgentBadge name={agent.name} color={agent.color} />,
              ...(splitAssigneeSections ? { section: t("单个 Agent") } : {}),
            })),
          ]}
          onChange={(groupId) => onChange({ ...filters, groupId })}
        />
      ) : null}
      {tags.length > 0 ? (
        <ChoiceSelect
          className="todo-filter-choice"
          emptyLabel={t("标签")}
          aria-label={t("标签")}
          value={filters.tag}
          options={[
            { value: "", label: t("所有标签") },
            ...tags.map((tag) => ({ value: tag, label: tag })),
          ]}
          onChange={(tag) => onChange({ ...filters, tag })}
        />
      ) : null}
      {showDue ? <button
        type="button"
        className="todo-today"
        aria-pressed={filters.due}
        aria-label={t("今天到期或已逾期")}
        data-tooltip={t("今天到期或已逾期")}
        onClick={() => onChange({ ...filters, due: !filters.due })}
      >
        <CalendarDays size={13} aria-hidden="true" />{t("今日到期")}
      </button> : null}
      {sort && onSort ? <ChoiceSelect
        className="todo-filter-choice todo-sort"
        aria-label={t("排序 Todo")}
        value={sort}
        options={[
          { value: "priority", label: t("按优先级"), icon: <Flag size={14} /> },
          { value: "due", label: t("按截止时间"), icon: <CalendarDays size={14} /> },
          { value: "recent", label: t("最近更新"), icon: <Clock3 size={14} /> },
        ]}
        onChange={onSort}
      /> : null}
      {hasActiveFilters ? (
        <button
          type="button"
          className="todo-filter-clear"
          aria-label={t("清除筛选")}
          data-tooltip={t("清除筛选")}
          onClick={(event) => {
            event.currentTarget.parentElement?.querySelector<HTMLElement>("select, .todo-today")?.focus();
            onChange(emptyTodoFilters);
          }}
        >
          <X size={14} aria-hidden="true" />
        </button>
      ) : null}
      <output className="todo-filter-results">{t("个人 Todo：{0} 条", resultCount)}</output>
    </div>
  );
}
