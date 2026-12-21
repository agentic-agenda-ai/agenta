import {
  CheckIcon,
  ChevronDownIcon,
  FileDiffIcon,
  GitBranchIcon,
  GitCommitHorizontalIcon,
  HistoryIcon,
  SearchIcon,
  XIcon,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { cn } from "../lib/cn";
import {
  filterChangeSources,
  sourceKey,
  type ChangeSourceTab,
  type ConversationChangeSource,
  type ConversationChangeSources,
} from "../lib/conversation-changes";
import { t } from "../lib/i18n";
import { Popover, PopoverPopup, PopoverTrigger } from "./t3-ui/popover";

const TURN_PREVIEW_LIMIT = 4;
const BRANCH_PREVIEW_LIMIT = 6;
const COMMIT_PREVIEW_LIMIT = 6;

export type ChangeSourcePickerProps = {
  source: ConversationChangeSource;
  sources: ConversationChangeSources | null | undefined;
  primaryBranches: readonly string[];
  managedBranches: readonly string[];
  allowManaged: boolean;
  turnLabels?: Readonly<Record<string, string>>;
  onSelect: (source: ConversationChangeSource) => void;
  disabled?: boolean;
};

type OptionGroup = {
  id: string;
  label: string;
  items: ConversationChangeSource[];
  moreLabel?: string;
  onMore?: () => void;
};

function sourceIcon(kind: ConversationChangeSource["kind"]) {
  switch (kind) {
    case "uncommitted":
      return FileDiffIcon;
    case "turn":
      return HistoryIcon;
    case "base":
      return GitBranchIcon;
    case "commit":
      return GitCommitHorizontalIcon;
  }
}

export function ChangeSourcePicker({
  source,
  sources,
  primaryBranches,
  managedBranches,
  allowManaged,
  turnLabels,
  onSelect,
  disabled,
}: ChangeSourcePickerProps) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [tab, setTab] = useState<ChangeSourceTab>("all");
  const [showManaged, setShowManaged] = useState(false);
  const [highlightedIndex, setHighlightedIndex] = useState(0);

  const searchRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  const activeKey = sourceKey(source);
  const commitMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const commit of sources?.commits ?? []) {
      map.set(commit.id, commit.summary);
    }
    return map;
  }, [sources?.commits]);

  const formatTurn = (turnId: string) =>
    turnLabels?.[turnId] ?? t("回合 {0}", turnId.slice(0, 8));

  const formatTitle = (entry: ConversationChangeSource) => {
    switch (entry.kind) {
      case "uncommitted":
        return t("未提交改动");
      case "turn":
        return formatTurn(entry.turnId);
      case "base":
        return entry.branch === sources?.baseBranch
          ? `${entry.branch} (${t("默认")})`
          : entry.branch;
      case "commit": {
        const summary = commitMap.get(entry.commit);
        return summary ? `${entry.commit.slice(0, 8)} · ${summary}` : entry.commit.slice(0, 8);
      }
    }
  };

  useEffect(() => {
    if (!open) return;
    setQuery("");
    setTab("all");
    setShowManaged(false);
    const frame = requestAnimationFrame(() => {
      searchRef.current?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [open]);

  const allMatched = useMemo(
    () =>
      filterChangeSources({
        sources,
        primaryBranches,
        managedBranches,
        allowManaged,
        showManaged,
        query,
        tab: "all",
        turnLabels,
      }),
    [sources, primaryBranches, managedBranches, allowManaged, showManaged, query, turnLabels],
  );

  const tabCounts = useMemo(() => {
    const total = filterChangeSources({
      sources,
      primaryBranches,
      managedBranches,
      allowManaged,
      showManaged,
      query,
      tab: "all",
      turnLabels,
    });
    return {
      branches: total.branches.length,
      commits: total.commits.length,
      turns: total.turns.length,
    };
  }, [sources, primaryBranches, managedBranches, allowManaged, showManaged, query, turnLabels]);

  const sectionCount =
    (primaryBranches.length > 0 || managedBranches.length > 0 ? 1 : 0) +
    ((sources?.commits.length ?? 0) > 0 ? 1 : 0) +
    ((sources?.turns.length ?? 0) > 0 ? 1 : 0);

  const groups = useMemo<OptionGroup[]>(() => {
    const hasQuery = query.trim().length > 0;
    const isAllIdle = tab === "all" && !hasQuery;
    const result: OptionGroup[] = [];

    if (tab === "all" && allMatched.uncommitted) {
      result.push({
        id: "uncommitted",
        label: t("工作区"),
        items: [{ kind: "uncommitted" }],
      });
    }

    if (tab === "all" || tab === "turns") {
      let turns = isAllIdle ? allMatched.turns.slice(0, TURN_PREVIEW_LIMIT) : allMatched.turns;
      if (isAllIdle && source.kind === "turn" && !turns.includes(source.turnId)) {
        turns = [...turns, source.turnId];
      }
      if (turns.length > 0) {
        result.push({
          id: "turns",
          label: t("已结束回合"),
          items: turns.map((turnId) => ({ kind: "turn", turnId })),
          moreLabel:
            isAllIdle && allMatched.turns.length > turns.length
              ? t("查看全部 {0} 个回合", allMatched.turns.length)
              : undefined,
          onMore: () => setTab("turns"),
        });
      }
    }

    if (tab === "all" || tab === "branches") {
      let branches = isAllIdle
        ? allMatched.branches.slice(0, BRANCH_PREVIEW_LIMIT)
        : allMatched.branches;
      if (isAllIdle && source.kind === "base" && !branches.includes(source.branch)) {
        branches = [...branches, source.branch];
      }
      if (branches.length > 0) {
        result.push({
          id: "branches",
          label: t("与基准分支比较"),
          items: branches.map((branch) => ({ kind: "base", branch })),
          moreLabel:
            isAllIdle && allMatched.branches.length > branches.length
              ? t("查看全部 {0} 个分支", allMatched.branches.length)
              : undefined,
          onMore: () => setTab("branches"),
        });
      }
    }

    if (tab === "all" || tab === "commits") {
      let commits = isAllIdle
        ? allMatched.commits.slice(0, COMMIT_PREVIEW_LIMIT)
        : allMatched.commits;
      if (
        isAllIdle &&
        source.kind === "commit" &&
        !commits.some((commit) => commit.id === source.commit)
      ) {
        commits = [
          ...commits,
          { id: source.commit, summary: commitMap.get(source.commit) ?? "" },
        ];
      }
      if (commits.length > 0) {
        result.push({
          id: "commits",
          label: t("提交"),
          items: commits.map((commit) => ({ kind: "commit", commit: commit.id })),
          moreLabel:
            isAllIdle && allMatched.commits.length > commits.length
              ? t("查看全部 {0} 个提交", allMatched.commits.length)
              : undefined,
          onMore: () => setTab("commits"),
        });
      }
    }

    return result;
  }, [allMatched, commitMap, query, source, tab]);

  const flatOptions = useMemo(
    () => groups.flatMap((group) => group.items),
    [groups],
  );

  useEffect(() => {
    if (!open) return;
    const selectedIndex = flatOptions.findIndex((entry) => sourceKey(entry) === activeKey);
    setHighlightedIndex(selectedIndex >= 0 ? selectedIndex : 0);
  }, [open, query, tab, activeKey, flatOptions]);

  function revealOption(index: number) {
    const entry = flatOptions[index];
    if (!entry) return;
    const key = sourceKey(entry);
    const node = [...(listRef.current?.querySelectorAll<HTMLElement>("[data-change-source-option]") ?? [])]
      .find((element) => element.dataset.changeSourceOption === key);
    node?.scrollIntoView({ block: "nearest" });
  }

  function commitSelection(entry: ConversationChangeSource) {
    onSelect(entry);
    setOpen(false);
  }

  function handlePopupKeyDown(event: KeyboardEvent<HTMLElement>) {
    if (event.key === "Escape") {
      event.stopPropagation();
      setOpen(false);
      return;
    }
    if (flatOptions.length > 0 && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
      event.preventDefault();
      const step = event.key === "ArrowDown" ? 1 : -1;
      const next = (highlightedIndex + step + flatOptions.length) % flatOptions.length;
      setHighlightedIndex(next);
      revealOption(next);
      return;
    }
    if (event.key === "Enter" && !event.nativeEvent.isComposing) {
      if (
        document.activeElement instanceof HTMLButtonElement &&
        document.activeElement.dataset.changeSourceControl === "true"
      ) {
        return;
      }
      const chosen = flatOptions[highlightedIndex];
      if (chosen) {
        event.preventDefault();
        commitSelection(chosen);
      }
    }
  }

  const TriggerIcon = sourceIcon(source.kind);
  const isDefaultBase = source.kind === "base" && source.branch === sources?.baseBranch;
  const triggerSummary = source.kind === "commit" ? commitMap.get(source.commit) : undefined;
  const hasManagedToggle =
    allowManaged &&
    managedBranches.length > 0 &&
    (tab === "branches" || (tab === "all" && !query.trim() && primaryBranches.length <= BRANCH_PREVIEW_LIMIT));

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        if (!disabled) setOpen(next);
      }}
    >
      <PopoverTrigger
        disabled={disabled}
        render={
          <button
            type="button"
            className="change-source-trigger"
            data-change-source-trigger=""
            data-source-key={activeKey}
            aria-label={t("变更来源")}
            aria-haspopup="dialog"
            aria-expanded={open}
            data-tooltip={formatTitle(source)}
          />
        }
      >
        <TriggerIcon className="change-source-trigger-icon" aria-hidden="true" />
        <span className="change-source-trigger-label">
          {source.kind === "uncommitted" ? (
            t("未提交改动")
          ) : source.kind === "turn" ? (
            formatTurn(source.turnId)
          ) : source.kind === "base" ? (
            <span className="change-source-mono">{source.branch}</span>
          ) : (
            <>
              <span className="change-source-sha">{source.commit.slice(0, 8)}</span>
              {triggerSummary ? (
                <span className="change-source-subject">{triggerSummary}</span>
              ) : null}
            </>
          )}
        </span>
        {isDefaultBase ? <span className="change-source-badge">{t("默认")}</span> : null}
        <ChevronDownIcon
          className={cn("change-source-chevron", open && "is-open")}
          aria-hidden="true"
        />
      </PopoverTrigger>

      <PopoverPopup
        side="bottom"
        align="start"
        sideOffset={6}
        padding="none"
        className="change-source-popover"
        onKeyDown={handlePopupKeyDown}
      >
        <div className="change-source-popover-panel" data-change-source-menu="">
          <div className="change-source-search-bar">
            <SearchIcon className="change-source-search-icon" aria-hidden="true" />
            <input
              ref={searchRef}
              type="text"
              value={query}
              data-change-source-search=""
              aria-label={t("搜索分支、提交或 SHA…")}
              placeholder={t("搜索分支、提交或 SHA…")}
              onChange={(event) => setQuery(event.currentTarget.value)}
            />
            {query ? (
              <button
                type="button"
                className="change-source-search-clear"
                data-change-source-control="true"
                aria-label={t("清空搜索")}
                onClick={() => {
                  setQuery("");
                  searchRef.current?.focus();
                }}
              >
                <XIcon className="size-3.5" aria-hidden="true" />
              </button>
            ) : null}
          </div>

          {sectionCount >= 2 ? (
            <div className="change-source-tabs" role="tablist" aria-label={t("变更来源分类")}>
              <button
                type="button"
                role="tab"
                data-change-source-control="true"
                aria-selected={tab === "all"}
                className={cn("change-source-tab", tab === "all" && "is-active")}
                onClick={() => setTab("all")}
              >
                {t("全部")}
              </button>
              <button
                type="button"
                role="tab"
                data-change-source-control="true"
                aria-selected={tab === "branches"}
                className={cn("change-source-tab", tab === "branches" && "is-active")}
                onClick={() => setTab("branches")}
              >
                {t("分支")} <span>{tabCounts.branches}</span>
              </button>
              <button
                type="button"
                role="tab"
                data-change-source-control="true"
                aria-selected={tab === "commits"}
                className={cn("change-source-tab", tab === "commits" && "is-active")}
                onClick={() => setTab("commits")}
              >
                {t("提交")} <span>{tabCounts.commits}</span>
              </button>
              {(sources?.turns.length ?? 0) > 0 ? (
                <button
                  type="button"
                  role="tab"
                  data-change-source-control="true"
                  aria-selected={tab === "turns"}
                  className={cn("change-source-tab", tab === "turns" && "is-active")}
                  onClick={() => setTab("turns")}
                >
                  {t("回合")} <span>{tabCounts.turns}</span>
                </button>
              ) : null}
            </div>
          ) : null}

          <div
            ref={listRef}
            className="change-source-list"
            role="listbox"
            aria-label={t("变更来源")}
          >
            {groups.length === 0 ? (
              <p className="change-source-empty">{t("没有匹配的变更来源")}</p>
            ) : (
              groups.map((group) => (
                <div key={group.id} className="change-source-group" role="group" aria-label={group.label}>
                  <div className="change-source-group-header">
                    <span>{group.label}</span>
                  </div>
                  {group.items.map((entry) => {
                    const key = sourceKey(entry);
                    const isSelected = key === activeKey;
                    const optionIndex = flatOptions.findIndex((item) => sourceKey(item) === key);
                    const isHighlighted = optionIndex === highlightedIndex;
                    const Icon = sourceIcon(entry.kind);
                    const isDefault =
                      entry.kind === "base" && entry.branch === sources?.baseBranch;
                    const commitSummary =
                      entry.kind === "commit" ? commitMap.get(entry.commit) : undefined;

                    return (
                      <button
                        key={key}
                        type="button"
                        role="option"
                        aria-selected={isSelected}
                        data-change-source-option={key}
                        data-highlighted={isHighlighted ? "" : undefined}
                        className={cn(
                          "change-source-option",
                          isSelected && "is-selected",
                          isHighlighted && "is-highlighted",
                        )}
                        data-tooltip={formatTitle(entry)}
                        onMouseEnter={() => {
                          if (optionIndex >= 0) setHighlightedIndex(optionIndex);
                        }}
                        onClick={() => commitSelection(entry)}
                      >
                        <Icon className="change-source-option-icon" aria-hidden="true" />
                        <span className="change-source-option-body">
                          {entry.kind === "uncommitted" ? (
                            <span className="change-source-option-title">{t("未提交改动")}</span>
                          ) : entry.kind === "turn" ? (
                            <span className="change-source-option-title">
                              {formatTurn(entry.turnId)}
                            </span>
                          ) : entry.kind === "base" ? (
                            <span className="change-source-option-title change-source-mono">
                              {entry.branch}
                            </span>
                          ) : (
                            <span className="change-source-commit-row">
                              <span className="change-source-sha">{entry.commit.slice(0, 8)}</span>
                              <span className="change-source-subject">
                                {commitSummary || entry.commit}
                              </span>
                            </span>
                          )}
                        </span>
                        <span className="change-source-option-trailing">
                          {isDefault ? (
                            <span className="change-source-badge">{t("默认")}</span>
                          ) : null}
                          {isSelected ? (
                            <CheckIcon className="change-source-check" aria-hidden="true" />
                          ) : null}
                        </span>
                      </button>
                    );
                  })}
                  {group.moreLabel && group.onMore ? (
                    <button
                      type="button"
                      data-change-source-control="true"
                      className="change-source-more"
                      onClick={group.onMore}
                    >
                      {group.moreLabel}
                    </button>
                  ) : null}
                </div>
              ))
            )}
          </div>

          {hasManagedToggle ? (
            <div className="change-source-footer">
              <button
                type="button"
                data-change-source-control="true"
                data-change-source-toggle-managed=""
                className="change-source-managed-toggle"
                onClick={() => setShowManaged((value) => !value)}
              >
                {showManaged
                  ? t("隐藏 agenta/* 分支")
                  : t("显示 {0} 个 agenta/* 分支", managedBranches.length)}
              </button>
            </div>
          ) : null}
        </div>
      </PopoverPopup>
    </Popover>
  );
}
