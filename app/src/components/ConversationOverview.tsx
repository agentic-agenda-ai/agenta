import { useId, useRef, useState } from "react";
import { t } from "../lib/i18n";
import type { Session } from "../protocol";
import { artifactKey, ConversationArtifactBrowser, useConversationArtifacts } from "./ConversationArtifacts";
import { ConversationFilesDialog } from "./ConversationFiles";
import "./conversation-overview.css";

const recentLimit = 4;

export function ConversationOverview({ session, onOpenChanges }: {
  session: Session;
  onOpenChanges?: () => void;
}) {
  const id = useId();
  const titleId = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [filesOpen, setFilesOpen] = useState(false);
  const [browse, setBrowse] = useState<{ startAt?: string }>();
  const { artifacts, status } = useConversationArtifacts(session, open);
  const canBrowseFiles = session.worktreePath && window.agenta?.listSessionFiles;

  return (
    <>
      <button ref={trigger} type="button" className="ghost-button conversation-overview-trigger"
        popoverTarget={id} aria-haspopup="dialog" aria-controls={id} aria-expanded={open}
        aria-label={t("对话概览")} title={t("对话概览")}>
        <span className="side-icon" data-icon="tasks" aria-hidden="true" />
        {t("概览")}
      </button>
      <div ref={panel} id={id} className="choice-popover conversation-overview" data-expanded={browse ? "" : undefined}
        popover="auto" role="dialog" aria-labelledby={titleId} tabIndex={-1}
        onToggle={(event) => {
          const next = event.newState === "open";
          setOpen(next);
          if (!next) setBrowse(undefined);
        }}>
        <header className="conversation-overview-heading">
          {browse ? (
            <button type="button" className="ghost-button" onClick={() => {
              setBrowse(undefined);
              panel.current?.focus({ preventScroll: true });
            }}>{t("返回概览")}</button>
          ) : null}
          <h2 id={titleId}>{t(browse ? "对话产物" : "对话概览")}</h2>
        </header>
        {browse ? (
          artifacts.length ? <ConversationArtifactBrowser sessionId={session.id} artifacts={artifacts} initialSelection={browse.startAt} />
            : <p className="conversation-overview-status" role="status">{status}</p>
        ) : (
          <>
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
              {artifacts.length > 0 ? (
                <ul className="conversation-overview-recent">
                  {artifacts.slice(0, recentLimit).map((artifact) => {
                    const key = artifactKey(artifact);
                    return (
                      <li key={key}>
                        <button type="button" title={artifact.path} onClick={() => setBrowse({ startAt: key })}>
                          <span className="side-icon" data-icon="tasks" aria-hidden="true" />
                          <span className="conversation-file-name">{artifact.title}</span>
                        </button>
                      </li>
                    );
                  })}
                </ul>
              ) : <p className="conversation-overview-status" role="status">{status}</p>}
              {artifacts.length > recentLimit ? (
                <button type="button" className="ghost-button conversation-overview-all" onClick={() => setBrowse({})}>
                  {t("查看全部产物")}
                </button>
              ) : null}
            </section>
          </>
        )}
      </div>
      {filesOpen ? <ConversationFilesDialog session={session} close={() => {
        setFilesOpen(false);
        trigger.current?.focus({ preventScroll: true });
      }} /> : null}
    </>
  );
}
