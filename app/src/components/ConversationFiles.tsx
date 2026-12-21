import { useEffect, useId, useState } from "react";
import { t } from "../lib/i18n";
import { summarizeTodoTitle } from "../lib/todos";
import type { PromoteSessionWorkspaceParams, Session, Workspace } from "../protocol";
import { useApp } from "../state";
import { Modal } from "./ui";
import "./conversation-files.css";

export function canPromoteDirectory(session: Session, home: string | undefined) {
  if (!home || !session.worktreePath || session.workspaceId || session.status === "archived") return false;
  const base = home.replace(/\\/g, "/").replace(/\/$/, "");
  const cwd = session.worktreePath.replace(/\\/g, "/");
  return [`${base}/scratch/${session.id}`, `${base}/worktrees/scratch/${session.id}`].includes(cwd);
}

export function ConversationFilesDialog({ session, close, onReference, onOpenFile, initialPath }: {
  initialPath?: string;
  session: Session;
  close: () => void;
  onReference?: (path: string) => void;
  onOpenFile?: (path: string) => void;
}) {
  const { toast } = useApp();
  const [parts, setParts] = useState<string[]>(() => initialPath?.split("/").filter(Boolean) ?? []);
  const [listing, setListing] = useState<{
    key: string; entries?: Array<{ name: string; directory: boolean }>;
  }>();
  const [retry, setRetry] = useState(0);
  const directory = parts.join("/");
  const key = JSON.stringify([session.id, directory, retry]);
  const bridge = window.agenta;
  const current = listing?.key === key ? listing : undefined;
  const entries = current?.entries;
  const error = current !== undefined && !entries;

  useEffect(() => {
    let current = true;
    void bridge?.listSessionFiles?.(session.id, directory)
      .then((result) => {
        if (!current) return;
        setListing({ key, entries: result.sort((a, b) => Number(b.directory) - Number(a.directory) ||
          a.name.localeCompare(b.name, undefined, { numeric: true })) });
      })
      .catch(() => { if (current) setListing({ key }); });
    return () => { current = false; };
  }, [bridge, session.id, directory, key]);

  function openPath(path: string) {
    void window.agenta?.openSessionFile(session.id, path).catch(() => toast(t("文件不可用"), "error"));
  }

  return (
    <Modal title={t(onReference ? "引用会话文件" : "文件")} onClose={close} width={460}>
      <div className="conversation-files-location">
        {parts.length > 0 ? (
          <button type="button" className="ghost-button" onClick={() => setParts(parts.slice(0, -1))}>
            {t("上一级")}
          </button>
        ) : null}
        <span data-tooltip={directory} data-tooltip-overflow="">{directory || t("当前对话目录")}</span>
        {!onReference && bridge?.openSessionFile ? <button type="button" className="ghost-button" onClick={() => openPath(directory)}>
          {t("在 Finder 中打开")}
        </button> : null}
      </div>
      <div className="conversation-file-list" aria-busy={Boolean(bridge?.listSessionFiles && !current)}>
        {entries?.map(({ name, directory: folder }) => (
          <button className="conversation-file-row" key={name} type="button"
            disabled={!folder && !onReference && !onOpenFile && !bridge?.openSessionFile} onClick={() => {
            if (folder) setParts([...parts, name]);
            else if (onReference) onReference([...parts, name].join("/"));
            else if (onOpenFile) {
              onOpenFile([...parts, name].join("/"));
              close();
            }
            else openPath([...parts, name].join("/"));
          }}>
            <span className="side-icon" data-icon={folder ? "folder" : "tasks"} aria-hidden="true" />
            <span className="conversation-file-name">{name}</span>
            {folder ? <span aria-hidden="true">›</span> : null}
          </button>
        ))}
        <div className="conversation-file-message" role="status">
          {!bridge?.listSessionFiles ? t("当前不可用") : error ? t("无法读取文件夹")
            : !entries ? t("正在读取文件…") : entries.length === 0 ? t("这里还没有文件") : null}
        </div>
        {error ? <button type="button" className="ghost-button" onClick={() => setRetry((value) => value + 1)}>{t("重试")}</button> : null}
      </div>
    </Modal>
  );
}

export function PromoteConversationDialog({ session, onClose, onProject }: {
  session: Session;
  onClose: () => void;
  onProject: (workspace: Workspace, sessionId: string) => void;
}) {
  const { rpc, refresh, toast } = useApp();
  const formId = useId();
  const [name, setName] = useState(summarizeTodoTitle(session.title));
  const [saving, setSaving] = useState(false);
  const close = () => { if (!saving) onClose(); };

  async function promote() {
    if (!name.trim() || saving) return;
    setSaving(true);
    try {
      const params: PromoteSessionWorkspaceParams = { sessionId: session.id, name: name.trim() };
      const workspace = await rpc<Workspace>("session.promoteWorkspace", params);
      await refresh().catch(() => {});
      onClose();
      onProject(workspace, session.id);
      toast(t("项目已添加"), "success");
    } catch {
      // The RPC shows the error.
    } finally {
      setSaving(false);
    }
  }

  return (
    <Modal title={t("转为项目")} onClose={close} width={460} footer={
      <>
        <button type="button" className="ghost-button" disabled={saving} onClick={close}>{t("取消")}</button>
        <button type="submit" form={formId} className="primary-button" disabled={!name.trim() || saving}>
          {t(saving ? "处理中…" : "添加项目")}
        </button>
      </>
    }>
      <form id={formId} className="conversation-project-form" onSubmit={(event) => {
        event.preventDefault();
        void promote();
      }}>
        <label>
          <span className="field-label">{t("项目名称")}</span>
          <input className="input" value={name} onChange={(event) => setName(event.target.value)} autoFocus maxLength={120} disabled={saving} />
        </label>
        <p>{t("将当前目录加入工作区。文件保留在原位置，可以继续这段对话。")}</p>
        <code>{session.worktreePath}</code>
      </form>
    </Modal>
  );
}
