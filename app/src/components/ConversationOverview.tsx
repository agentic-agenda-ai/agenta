import { useId, useRef, useState } from "react";
import { t } from "../lib/i18n";
import type { Session } from "../protocol";
import { artifactKey, useArtifactWorkspace } from "./ConversationArtifacts";
import { ConversationFilesDialog } from "./ConversationFiles";
import "./conversation-overview.css";

const recentLimit = 4;

export function ConversationOverview({ session, onOpenChanges }: {
  session: Session;
  onOpenChanges?: () => void;
}) {
  const id = useId();
  const titleId = useId();
  const artifactsId = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [filesOpen, setFilesOpen] = useState(false);
  const [showAll, setShowAll] = useState(false);
  const { artifacts, status, activeArtifact, onOverviewToggle, openArtifact } = useArtifactWorkspace();
  const canBrowseFiles = session.worktreePath && window.agenta?.listSessionFiles;
  const displayed = showAll ? artifacts : artifacts.slice(0, recentLimit);

  return (
    <>
      <button ref={trigger} type="button" className="ghost-button conversation-overview-trigger"
        popoverTarget={id} aria-haspopup="dialog" aria-controls={id} aria-expanded={open}
        aria-label={t("对话概览")} title={t("对话概览")}>
        <span className="side-icon" data-icon="tasks" aria-hidden="true" />
        {t("概览")}
      </button>
      <div ref={panel} id={id} className="choice-popover conversation-overview"
        popover="auto" role="dialog" aria-labelledby={titleId} tabIndex={-1}
        onToggle={(event) => {
          const next = event.newState === "open";
          setOpen(next);
          onOverviewToggle(next);
        }}>
        <header className="conversation-overview-heading">
          <h2 id={titleId}>{t("对话概览")}</h2>
        </header>
        {canBrowseFiles || onOpenChanges ? (
          <div className="conversation-overview-actions">
            {canBrowseFiles ? (
              <button type="button" className="ghost-button" onClick={() => {
                panel.current?.hidePopover();
                setFilesOpen(true);
              }}>
                <span className="side-icon" data-icon="folder" aria-hidden="true" />
                {t("文件")}
              </button>
            ) : null}
            {onOpenChanges ? (
              <button type="button" className="ghost-button" onClick={() => {
                panel.current?.hidePopover();
                onOpenChanges();
              }}>{t("变更")}</button>
            ) : null}
          </div>
        ) : null}
        <section className="conversation-overview-artifacts" aria-label={t("产物")}>
          <h3>{t("产物")}{artifacts.length > 0 ? <span>{artifacts.length}</span> : null}</h3>
          {displayed.length > 0 ? (
            <ul id={artifactsId} className="conversation-overview-recent">
              {displayed.map((artifact) => {
                const key = artifactKey(artifact);
                return (
                  <li key={key}>
                    <button type="button" title={artifact.path} aria-current={key === activeArtifact ? "true" : undefined}
                      onClick={() => {
                        openArtifact(artifact);
                        panel.current?.hidePopover();
                      }}>
                      <span className="side-icon" data-icon="tasks" aria-hidden="true" />
                      <span className="conversation-file-name">{artifact.title}</span>
                    </button>
                  </li>
                );
              })}
            </ul>
          ) : <p className="conversation-overview-status" role="status">{status}</p>}
          {artifacts.length > recentLimit ? (
            <button type="button" className="ghost-button conversation-overview-all" aria-expanded={showAll}
              aria-controls={artifactsId} onClick={() => setShowAll(!showAll)}>
              {t(showAll ? "收起产物列表" : "查看全部产物")}
            </button>
          ) : null}
        </section>
      </div>
      {filesOpen ? <ConversationFilesDialog session={session} close={() => {
        setFilesOpen(false);
        trigger.current?.focus({ preventScroll: true });
      }} /> : null}
    </>
  );
}
