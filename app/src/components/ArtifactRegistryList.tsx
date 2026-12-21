import { Fragment, useState } from "react";
import {
  ChevronDownIcon, ChevronRightIcon, CopyIcon, PinIcon, PinOffIcon, SearchIcon,
} from "lucide-react";
import {
  aggregateArtifacts, artifactFileName, artifactGroups, artifactKey, disambiguateArtifactLabels,
  filterArtifacts, type ArtifactGroup,
} from "../lib/conversation-artifacts";
import { runtimeLabel } from "../lib/format";
import { t } from "../lib/i18n";
import type { ConversationArtifact, Session } from "../protocol";
import { ArtifactFileIcon } from "./ArtifactFileIcon";
import { SearchField } from "./SearchField";
import type { useArtifactRegistry } from "./useArtifactRegistry";
import "./artifact-registry-list.css";

type Registry = ReturnType<typeof useArtifactRegistry>;

export function ArtifactPin({ item, pin }: { item: ConversationArtifact; pin: Registry["pin"] }) {
  const Icon = item.pinned ? PinOffIcon : PinIcon;
  const label = t(item.pinned ? "取消置顶" : "置顶");
  return <button type="button" className="conversation-artifact-index-copy artifact-pin"
    data-tooltip={label} aria-label={label} aria-pressed={!!item.pinned} onClick={() => void pin(item)}>
    <Icon size={14} aria-hidden="true" />
  </button>;
}

export function ArtifactRegistryList({ registry, sessions, compact, onOpen, onCopy }: {
  registry: Registry;
  sessions: readonly Session[];
  compact?: boolean;
  onOpen: (a: ConversationArtifact) => void;
  onCopy: (a: ConversationArtifact, id: string) => void;
}) {
  const { artifacts, showAll, scope, status, retry, pin } = registry;
  const [query, setQuery] = useState("");
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  const entries = new Map(sessions.map(s => [s.id, s]));
  const sourceLabel = (item: ConversationArtifact) => {
    const session = item.sessionId ? entries.get(item.sessionId) : undefined;
    return [item.agentName, session && runtimeLabel[session.runtime], item.sessionTitle || session?.title]
      .filter(Boolean).join(" · ");
  };
  const visible = filterArtifacts(artifacts, query, sourceLabel);
  const groups: ArtifactGroup[] = showAll
    ? aggregateArtifacts(visible)
    : visible.map(item => ({ key: artifactKey(item), primary: item, others: [], otherSessions: 0 }));
  const byPrimary = new Map(groups.map(group => [artifactKey(group.primary), group]));
  const displayItems = groups.map(group => group.primary);
  const { primary, references } = artifactGroups(displayItems);
  const hints = disambiguateArtifactLabels(displayItems);

  function toggleSources(key: string) {
    setExpanded(previous => {
      const next = new Set(previous);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }

  function renderRow(group: ArtifactGroup) {
    const item = group.primary;
    const key = artifactKey(item);
    const name = artifactFileName(item);
    const description = item.title !== name ? item.title : undefined;
    const hint = hints.get(key);
    const id = item.sessionId;
    const session = id ? entries.get(id) : undefined;
    const owner = showAll && [item.agentName, session && runtimeLabel[session.runtime],
      item.sessionTitle || session?.title].filter(Boolean).join(" · ");
    const missing = item.exists === false;
    const Row = compact ? "div" : "li";
    const hasOthers = group.others.length > 0;
    const open = hasOthers && expanded.has(group.key);
    const toggleLabel = t("另见于 {0} 个会话", group.otherSessions);
    return (
      <Row key={group.key} className={compact ? "conversation-nav-artifact-row"
        : hasOthers ? "artifact-registry-group" : undefined}>
        <button type="button" className={compact ? "conversation-nav-artifact-main" : undefined}
          data-tooltip={item.path} data-tooltip-overflow="" disabled={missing || !id} onClick={() => onOpen(item)}>
          <ArtifactFileIcon artifact={item} className="conversation-nav-icon" size={compact ? 15 : 16} />
          <span className="artifact-row-text">
            <strong data-tooltip-text="" data-tooltip={compact ? description : undefined}>{name}</strong>
            {!compact && description && <small data-tooltip={description} data-tooltip-overflow="">{description}</small>}
            {hint && <small className="artifact-dir" data-tooltip={hint} data-tooltip-overflow="">{hint}</small>}
            {owner && <small data-tooltip={owner} data-tooltip-overflow="">{owner}</small>}
            {missing ? <small className="artifact-missing">{t("文件已移动或删除")}</small>
              : !compact && !hint && item.path !== name ? <small>{item.path}</small> : null}
          </span>
        </button>
        {hasOthers && (
          <button type="button" className="artifact-source-toggle" aria-expanded={open}
            aria-label={toggleLabel} data-tooltip={toggleLabel} onClick={() => toggleSources(group.key)}>
            {open ? <ChevronDownIcon size={12} aria-hidden="true" />
              : <ChevronRightIcon size={12} aria-hidden="true" />}
            <span>{toggleLabel}</span>
          </button>
        )}
        <ArtifactPin item={item} pin={pin} />
        <button type="button" disabled={missing || !id} data-action="copy-path"
          className={compact ? "conversation-nav-action-btn" : "conversation-artifact-index-copy"}
          aria-label={t("复制路径")} data-tooltip={t("复制路径")} onClick={() => id && onCopy(item, id)}>
          <CopyIcon size={14} aria-hidden="true" />
        </button>
        {!compact && open && (
          <div className="artifact-source-list" role="group" aria-label={t("来源会话")}>
            {group.others.map(other => {
              const otherId = other.sessionId;
              const otherMissing = other.exists === false;
              const label = sourceLabel(other) || otherId || t("来源会话");
              return (
                <div key={artifactKey(other)} className="artifact-source-row">
                  <button type="button" className="artifact-source-main" data-tooltip={other.path} data-tooltip-overflow=""
                    disabled={otherMissing || !otherId} onClick={() => onOpen(other)}>
                    <span className="artifact-source-owner" data-tooltip-text="">{label}</span>
                    {otherMissing && <small className="artifact-missing">{t("文件已移动或删除")}</small>}
                  </button>
                  <ArtifactPin item={other} pin={pin} />
                  <button type="button" disabled={otherMissing || !otherId} data-action="copy-path"
                    className="conversation-artifact-index-copy"
                    aria-label={t("复制路径")} data-tooltip={t("复制路径")}
                    onClick={() => otherId && onCopy(other, otherId)}>
                    <CopyIcon size={14} aria-hidden="true" />
                  </button>
                </div>
              );
            })}
          </div>
        )}
      </Row>
    );
  }

  function renderEntry(group: ArtifactGroup) {
    const row = renderRow(group);
    if (!compact || !group.others.length || !expanded.has(group.key)) return row;
    return (
      <Fragment key={group.key}>
        {row}
        {group.others.map(other => renderRow({
          key: artifactKey(other), primary: other, others: [], otherSessions: 0,
        }))}
      </Fragment>
    );
  }

  const rows = (items: ConversationArtifact[]) => {
    const elements = items.flatMap(item => {
      const group = byPrimary.get(artifactKey(item));
      return group ? [renderEntry(group)] : [];
    });
    return compact ? elements : <ul>{elements}</ul>;
  };
  const hasRows = primary.length > 0 || references.length > 0;
  const noMatches = query.trim().length > 0 && !hasRows && artifacts.length > 0;
  const groupsMarkup = <>
    {primary.length > 0 && <>
      {!compact && <h3 className="artifact-section-title">{t("主要产物")} · {primary.length}</h3>}
      {rows(primary)}
    </>}
    {references.length > 0 && <details key={String(showAll)} open={query.trim() ? true : undefined} className="artifact-references">
      <summary>{t("提及的参考文件")} · {references.length}</summary>
      {rows(references)}
    </details>}
  </>;
  return <>
    {scope && <div className="artifact-scope" role="group" aria-label={t("产物范围")}>
      <button type="button" aria-pressed={!showAll} onClick={() => scope.select(false)}>
        {t("当前会话")} <span>{scope.current ?? "…"}</span>
      </button>
      <button type="button" aria-pressed={showAll} onClick={() => scope.select(true)}>
        {t("本 Todo 全部")} <span>{scope.total ?? "…"}</span>
      </button>
    </div>}
    {!compact && (
      <SearchField className="artifact-search" label={t("搜索文件名、路径、说明或会话")}
        value={query} onChange={setQuery} clearOnEscape>
        <SearchIcon className="artifact-search-icon" size={14} aria-hidden="true" />
      </SearchField>
    )}
    {compact && hasRows
      ? <div className="conversation-nav-artifact-list">{groupsMarkup}</div>
      : groupsMarkup}
    {noMatches && <p className="artifact-status" role="status">{t("没有匹配的产物")}</p>}
    {(!artifacts.length || retry) && <p className="artifact-status" role="status">{status}</p>}
    {retry && <button type="button" className="ghost-button" onClick={retry}>{t("重试")}</button>}
  </>;
}
