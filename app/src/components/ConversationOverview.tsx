import { artifactGroups, artifactLabel, disambiguateArtifactLabels } from "../lib/conversation-artifacts";
import { ArtifactPin } from "./ArtifactRegistryList";
import { useId, useRef, useState } from "react";
import { FolderOpenIcon, PaperclipIcon } from "lucide-react";
import { t } from "../lib/i18n";
import type { Session } from "../protocol";
import { artifactKey, useConversationWorkspace } from "./ConversationArtifacts";
import { ArtifactFileIcon } from "./ArtifactFileIcon";
import { ConversationFilesDialog } from "./ConversationFiles";
import "./conversation-overview.css";

const recentLimit = 4;

export type ConversationToolAction = {
  label: string;
  onSelect: () => void;
  disabled?: boolean;
};

export function ConversationOverview({ session, onOpenChanges, actions }: {
  session: Session;
  onOpenChanges?: () => void;
  actions: ConversationToolAction[];
}) {
  const id = useId();
  const titleId = useId();
  const artifactsId = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [filesOpen, setFilesOpen] = useState(false);
  const [showAll, setShowAll] = useState(false);
  const { artifacts, pin, status, activeArtifact, onOverviewToggle, openArtifact, showExecution, toggleExecution } = useConversationWorkspace();
  const canBrowseFiles = session.worktreePath && window.agenta?.listSessionFiles;
  const { primary, references } = artifactGroups(artifacts);
  const displayed = showAll ? primary : primary.slice(0, recentLimit);
  const hints = disambiguateArtifactLabels(artifacts);

  const row = (artifact: typeof artifacts[number]) => {
    const key = artifactKey(artifact);
    return (
      <li key={key} className="conversation-nav-artifact-row">
        <button type="button" title={artifact.path} disabled={artifact.exists === false} aria-current={key === activeArtifact ? "true" : undefined}
          onClick={() => {
            openArtifact(artifact);
            panel.current?.hidePopover();
          }}>
          <ArtifactFileIcon artifact={artifact} className="conversation-nav-icon" size={14} />
          <span className="conversation-file-name">{artifactLabel(artifact, hints)}{artifact.exists === false && " · " + t("文件已移动或删除")}</span>
        </button>
        <ArtifactPin item={artifact} pin={pin} />
      </li>
    );
  };
  return (
    <>
      <button ref={trigger} type="button" className="ghost-button conversation-overview-trigger"
        popoverTarget={id} aria-haspopup="dialog" aria-controls={id} aria-expanded={open}
        data-execution={showExecution ? "" : undefined}
        aria-label={t("会话工具")} data-tooltip={t("会话工具")}>
        <PaperclipIcon size={14} strokeWidth={1.7} aria-hidden="true" />
        <span className="conversation-overview-label" aria-hidden="true">{t("会话工具")}</span>
      </button>
      <div ref={panel} id={id} className="choice-popover conversation-overview"
        popover="auto" role="dialog" aria-labelledby={titleId} tabIndex={-1}
        onToggle={(event) => {
          const next = event.newState === "open";
          setOpen(next);
          onOverviewToggle(next);
        }}>
        <header className="conversation-overview-heading">
          <h2 id={titleId}>{t("会话工具")}</h2>
        </header>
        <div className="conversation-overview-actions">
          {canBrowseFiles ? (
            <button type="button" className="ghost-button" onClick={() => {
              panel.current?.hidePopover();
              setFilesOpen(true);
            }}>
              <FolderOpenIcon size={14} strokeWidth={1.7} aria-hidden="true" />
              {t("文件")}
            </button>
          ) : null}
          {onOpenChanges ? (
            <button type="button" className="ghost-button" onClick={() => {
              panel.current?.hidePopover();
              onOpenChanges();
            }}>{t("变更")}</button>
          ) : null}
          <button type="button" className="ghost-button" aria-pressed={showExecution} onClick={() => {
            panel.current?.hidePopover();
            toggleExecution();
          }}>{t("执行记录")}</button>
        </div>
        <section className="conversation-overview-artifacts" aria-label={t("产物")}>
          <h3>{t("产物")}{artifacts.length > 0 ? <span>{artifacts.length}</span> : null}</h3>
          {displayed.length > 0 ? (
            <ul id={artifactsId} className="conversation-overview-recent">
              {displayed.map(row)}
            </ul>
          ) : references.length ? null : <p className="conversation-overview-status" role="status">{status}</p>}
          {references.length > 0 && <details className="artifact-references">
            <summary>{t("提及的参考文件")} · {references.length}</summary>
            <ul className="conversation-overview-recent">{references.map(row)}</ul>
          </details>}
          {primary.length > recentLimit ? (
            <button type="button" className="ghost-button conversation-overview-all" aria-expanded={showAll}
              aria-controls={artifactsId} onClick={() => setShowAll(!showAll)}>
              {t(showAll ? "收起产物列表" : "查看全部产物")}
            </button>
          ) : null}
        </section>
        {actions.length ? (
          <div className="conversation-overview-options" role="group" aria-label={t("对话选项")}>
            {actions.map(({ label, onSelect, disabled }) => (
              <button type="button" key={label} disabled={disabled} onClick={() => {
                panel.current?.hidePopover();
                onSelect();
              }}>{label}</button>
            ))}
          </div>
        ) : null}
      </div>
      {filesOpen ? <ConversationFilesDialog session={session} close={() => {
        setFilesOpen(false);
        trigger.current?.focus({ preventScroll: true });
      }} /> : null}
    </>
  );
}
