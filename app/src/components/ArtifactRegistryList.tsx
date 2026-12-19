import { CopyIcon, PinIcon, PinOffIcon } from "lucide-react";
import { artifactFileName, artifactGroups, artifactKey, disambiguateArtifactLabels } from "../lib/conversation-artifacts";
import { runtimeLabel } from "../lib/format";
import { t } from "../lib/i18n";
import type { ConversationArtifact, Session } from "../protocol";
import { ArtifactFileIcon } from "./ArtifactFileIcon";
import type { useArtifactRegistry } from "./useArtifactRegistry";

type Registry = ReturnType<typeof useArtifactRegistry>;

export function ArtifactPin({ item, pin }: { item: ConversationArtifact; pin: Registry["pin"] }) {
  const Icon = item.pinned ? PinOffIcon : PinIcon;
  const label = t(item.pinned ? "取消置顶" : "置顶");
  return <button type="button" className="conversation-artifact-index-copy artifact-pin"
    title={label} aria-label={label} aria-pressed={!!item.pinned} onClick={() => void pin(item)}>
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
  const { primary, references } = artifactGroups(artifacts);
  const hints = disambiguateArtifactLabels(artifacts);
  const entries = new Map(sessions.map(s => [s.id, s]));
  function renderRow(item: ConversationArtifact) {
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
    return (
      <Row key={key} className={compact ? "conversation-nav-artifact-row" : undefined}>
        <button type="button" className={compact ? "conversation-nav-artifact-main" : undefined}
          title={item.path} disabled={missing || !id} onClick={() => onOpen(item)}>
          <ArtifactFileIcon artifact={item} className="conversation-nav-icon" size={compact ? 15 : 16} />
          <span className="artifact-row-text">
            <strong title={compact ? description : undefined}>{name}</strong>
            {!compact && description && <small title={description}>{description}</small>}
            {hint && <small className="artifact-dir" title={hint}>{hint}</small>}
            {owner && <small title={owner}>{owner}</small>}
            {missing ? <small className="artifact-missing">{t("文件已移动或删除")}</small>
              : !compact && !hint && item.path !== name ? <small>{item.path}</small> : null}
          </span>
        </button>
        <ArtifactPin item={item} pin={pin} />
        <button type="button" disabled={missing || !id} data-action="copy-path"
          className={compact ? "conversation-nav-action-btn" : "conversation-artifact-index-copy"}
          aria-label={t("复制路径")} title={t("复制路径")} onClick={() => id && onCopy(item, id)}>
          <CopyIcon size={14} aria-hidden="true" />
        </button>
      </Row>
    );
  }
  const rows = (items: ConversationArtifact[]) => compact ? items.map(renderRow) : <ul>{items.map(renderRow)}</ul>;
  const groups = <>
    {primary.length > 0 && <>
      {!compact && <h3 className="artifact-section-title">{t("主要产物")} · {primary.length}</h3>}
      {rows(primary)}
    </>}
    {references.length > 0 && <details key={String(showAll)} className="artifact-references">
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
    {compact && (primary.length > 0 || references.length > 0)
      ? <div className="conversation-nav-artifact-list">{groups}</div>
      : groups}
    {(!artifacts.length || retry) && <p className="artifact-status" role="status">{status}</p>}
    {retry && <button type="button" className="ghost-button" onClick={retry}>{t("重试")}</button>}
  </>;
}
