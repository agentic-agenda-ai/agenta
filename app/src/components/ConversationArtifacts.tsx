import { useEffect, useEffectEvent, useRef, useState } from "react";
import { workspaceArtifactReferences } from "../lib/conversation-artifacts";
import { dateTime } from "../lib/format";
import { t } from "../lib/i18n";
import type {
  ConversationArtifact, ConversationArtifactPreview, ListSessionArtifactsParams, ReadSessionArtifactParams, Session,
} from "../protocol";
import { useApp } from "../state";
import { Markdown } from "./Markdown";
import { Modal } from "./ui";
import { visibleConversationEvents } from "./useConversationActions";
import "./conversation-artifacts.css";

function artifactKey({ source, path }: ConversationArtifact) {
  return `${source}:${path}`;
}

export function ConversationArtifacts({ session }: { session: Session }) {
  const { connection, eventsBySession, rpc } = useApp();
  const [artifacts, setArtifacts] = useState<ConversationArtifact[]>();
  const [error, setError] = useState(false);
  const [open, setOpen] = useState(false);
  const [selection, setSelection] = useState<string>();
  const trigger = useRef<HTMLButtonElement>(null);
  const events = eventsBySession[session.id];
  const selected = artifacts?.find((artifact) => artifactKey(artifact) === selection) ?? artifacts?.[0];
  const readWorkspaceFiles = useEffectEvent(() => workspaceArtifactReferences(visibleConversationEvents(events) ?? []));

  // Ignore streamed chunks. A completed message or tool provides a stable file reference.
  let revision = 0;
  for (let i = (events?.length ?? 0) - 1; events && i >= 0; i -= 1) {
    const event = events[i];
    if (event.kind === "assistant_message" || event.kind === "file_change" || event.kind === "turn_completed" ||
        (event.kind === "tool_completed" && session.runtime === "antigravity") ||
        (event.kind === "notice" && (event.data as { historyRewind?: unknown } | null)?.historyRewind)) {
      revision = event.seq;
      break;
    }
  }

  useEffect(() => {
    if (connection !== "online" || (!session.worktreePath && !session.nativeSessionId)) return;
    let active = true;
    const timer = window.setTimeout(() => {
      setError(false);
      const params: ListSessionArtifactsParams = {
        sessionId: session.id,
        workspaceFiles: session.worktreePath ? readWorkspaceFiles() : [],
      };
      void rpc<ConversationArtifact[]>("session.artifacts", params).then((result) => {
        if (active) setArtifacts(result);
      }).catch(() => { if (active) setError(true); });
    }, 150);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [connection, open, revision, rpc, session.id, session.nativeSessionId, session.worktreePath]);

  if (!session.worktreePath && (session.runtime !== "antigravity" || !session.nativeSessionId)) return null;

  return (
    <>
      <button ref={trigger} type="button" className="ghost-button" aria-haspopup="dialog" aria-expanded={open}
        onClick={() => setOpen(true)}>
        {t("产物")}{artifacts?.length ? <span className="conversation-artifact-count">{artifacts.length}</span> : null}
      </button>
      {open ? (
        <Modal title={t("对话产物")} width={840} onClose={() => {
          setOpen(false);
          trigger.current?.focus();
        }}>
          {selected && artifacts ? (
            <div className="conversation-artifacts">
              <ul className="conversation-artifact-list" aria-label={t("产物")}>
                {artifacts.map((artifact) => {
                  const key = artifactKey(artifact);
                  return (
                    <li key={key}>
                      <button type="button" title={artifact.path} autoFocus={artifact === selected}
                        aria-current={artifact === selected ? "true" : undefined}
                        onClick={() => setSelection(key)}>
                        <span>{artifact.title}</span>
                        <time dateTime={artifact.updatedAt}>{dateTime(artifact.updatedAt)}</time>
                      </button>
                    </li>
                  );
                })}
              </ul>
              <ArtifactPreview key={`${artifactKey(selected)}:${selected.updatedAt}`} artifact={selected} sessionId={session.id} />
            </div>
          ) : (
            <div className="conversation-file-message" role="status">
              {error ? t("无法读取产物列表") : artifacts ? t("这段对话还没有产物。")
                : connection === "online" ? t("正在读取文件…") : t("当前不可用")}
            </div>
          )}
        </Modal>
      ) : null}
    </>
  );
}

function ArtifactPreview({ artifact, sessionId }: { artifact: ConversationArtifact; sessionId: string }) {
  const { rpc, toast } = useApp();
  const [preview, setPreview] = useState<ConversationArtifactPreview>();
  const [error, setError] = useState(false);
  const { format, path, source } = artifact;
  const bridge = window.agenta;
  const canOpen = source === "workspace" && bridge?.openSessionFile;

  useEffect(() => {
    if (format === "file") return;
    let active = true;
    const params: ReadSessionArtifactParams = { sessionId, path, source };
    void rpc<ConversationArtifactPreview>("session.artifactPreview", params).then((result) => {
      if (active) setPreview(result);
    }).catch(() => { if (active) setError(true); });
    return () => { active = false; };
  }, [format, path, rpc, sessionId, source]);

  return (
    <article className="conversation-artifact-preview">
      <header>
        <div>
          <h3>{artifact.title}</h3>
          <small>{path}</small>
        </div>
        {canOpen ? <button type="button" className={format === "file" ? "primary-button" : "ghost-button"}
          onClick={() => void bridge.openSessionFile(sessionId, path).catch(() => toast(t("文件不可用"), "error"))}>
          {t("打开原文件")}
        </button> : null}
      </header>
      {format === "file" ? (canOpen ? null : <p>{t("请在 Agenta 桌面端打开此文件。")}</p>) : (
        <div className="conversation-artifact-content" aria-busy={!preview && !error}>
          {preview ? (
            <>
              {format === "markdown" ? <Markdown text={preview.content} /> : <pre>{preview.content}</pre>}
              {preview.truncated ? <p role="status">{t("预览仅显示文件开头。")}</p> : null}
            </>
          ) : <p role="status">{t(error ? "无法预览产物" : "正在读取文件…")}</p>}
        </div>
      )}
    </article>
  );
}
