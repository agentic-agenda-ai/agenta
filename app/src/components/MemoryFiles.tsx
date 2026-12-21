import { CopyIcon, EyeIcon, FileTextIcon, FolderOpenIcon, SquareArrowOutUpRightIcon } from "lucide-react";
import { useEffect, useState } from "react";
import type { ConversationArtifactPreview } from "../protocol";
import { copyTextWithFeedback } from "../lib/clipboard";
import { t } from "../lib/i18n";
import { useApp } from "../state";
import { MemoryMarkdown } from "./MemoryMarkdown";
import { Modal } from "./ui";

function fileOpenBridge() {
  const bridge = window.agenta;
  if (!bridge || bridge.remoteId) return undefined;
  if (!bridge.openLocalFile && !bridge.openPath) return undefined;
  return bridge;
}

export async function openLocalFilePath(
  path: string,
  action: "reveal" | "default",
): Promise<boolean> {
  const bridge = fileOpenBridge();
  if (!bridge || !path) return false;
  if (bridge.openLocalFile) {
    await bridge.openLocalFile(path, action);
    return true;
  }
  if (!bridge.openPath) return false;
  await bridge.openPath(path, action === "reveal");
  return true;
}

function isMarkdownPath(path: string): boolean {
  return /\.(?:md|markdown|mdown|mkd)$/i.test(path);
}

export function MemoryFilePreviewModal({
  path,
  title,
  onClose,
}: {
  path: string;
  title?: string;
  onClose: () => void;
}) {
  const { rpc, connection, toast } = useApp();
  const [state, setState] = useState<{
    path: string;
    loading?: boolean;
    value?: ConversationArtifactPreview;
    error?: string;
  }>({ path });
  const canOpen = Boolean(fileOpenBridge());

  useEffect(() => {
    if (connection !== "online") {
      setState({ path, error: t("连接恢复后可用") });
      return;
    }
    let active = true;
    setState({ path, loading: true });
    void rpc<ConversationArtifactPreview>("file.preview", { path }, { quiet: true })
      .then((value) => {
        if (active) setState({ path, value });
      })
      .catch((error) => {
        if (active) {
          setState({
            path,
            error: error instanceof Error ? error.message : t("无法预览文件"),
          });
        }
      });
    return () => {
      active = false;
    };
  }, [connection, path, rpc]);

  const preview = state.path === path ? state.value : undefined;
  const error = state.path === path ? state.error : undefined;
  const loading = state.path === path ? state.loading : true;

  async function open(action: "reveal" | "default") {
    try {
      if (!(await openLocalFilePath(path, action))) {
        toast(t("无法打开路径"), "error");
      }
    } catch {
      toast(t("无法打开路径"), "error");
    }
  }

  return (
    <Modal
      title={title ? t("预览 · {0}", title) : t("预览文件")}
      width={780}
      onClose={onClose}
      footer={
        <>
          <button
            type="button"
            className="ghost-button"
            onClick={() => void copyTextWithFeedback(path, toast, "已复制路径")}
          >
            <CopyIcon size={13} aria-hidden="true" />
            <span>{t("复制路径")}</span>
          </button>
          {canOpen ? (
            <>
              <button type="button" className="ghost-button" onClick={() => void open("reveal")}>
                <FolderOpenIcon size={13} aria-hidden="true" />
                <span>{t("在 Finder 中显示")}</span>
              </button>
              <button type="button" className="primary-button" onClick={() => void open("default")}>
                <SquareArrowOutUpRightIcon size={13} aria-hidden="true" />
                <span>{t("打开文件")}</span>
              </button>
            </>
          ) : null}
          <button type="button" className="ghost-button" onClick={onClose}>
            {t("关闭")}
          </button>
        </>
      }
    >
      <div className="memory-file-preview" data-memory-file-preview={path}>
        <div className="memory-file-preview-path" title={path}>
          <FileTextIcon size={13} aria-hidden="true" />
          <code>{path}</code>
        </div>
        {loading ? (
          <p className="settings-row-meta" role="status">{t("正在读取文件…")}</p>
        ) : error ? (
          <p className="todo-inline-error" role="alert">{error}</p>
        ) : preview ? (
          <div className="memory-file-preview-body">
            {isMarkdownPath(path) ? (
              <div className="memory-markdown">
                <MemoryMarkdown text={preview.content} />
              </div>
            ) : (
              <pre>{preview.content}</pre>
            )}
          </div>
        ) : null}
        {preview?.truncated ? (
          <p className="settings-row-meta">{t("文件较大，仅显示前部分内容。")}</p>
        ) : null}
      </div>
    </Modal>
  );
}

export function MemoryFileActions({
  path,
  title,
  compact = false,
  hidePath = false,
  showCopy = true,
}: {
  path?: string | null;
  title?: string;
  compact?: boolean;
  hidePath?: boolean;
  showCopy?: boolean;
}) {
  const { toast } = useApp();
  const [previewOpen, setPreviewOpen] = useState(false);
  if (!path) return null;
  const canOpen = Boolean(fileOpenBridge());

  async function open(action: "reveal" | "default") {
    try {
      if (!(await openLocalFilePath(path!, action))) {
        toast(t("无法打开路径"), "error");
      }
    } catch {
      toast(t("无法打开路径"), "error");
    }
  }

  return (
    <div
      className={`memory-file-actions${compact ? " is-compact" : ""}`}
      data-memory-file-path={path}
    >
      {!hidePath ? (
        <button
          type="button"
          className="memory-file-path-button"
          data-tooltip={path}
          onClick={() => setPreviewOpen(true)}
        >
          <FileTextIcon size={12} aria-hidden="true" />
          <span className="memory-file-path-text">{path}</span>
        </button>
      ) : null}
      <button
        type="button"
        className="memory-action-button"
        aria-label={t("预览文件")}
        data-tooltip={t("预览文件")}
        onClick={() => setPreviewOpen(true)}
      >
        <EyeIcon size={13} aria-hidden="true" />
      </button>
      {canOpen ? (
        <button
          type="button"
          className="memory-action-button"
          aria-label={t("在 Finder 中显示")}
          data-tooltip={t("在 Finder 中显示")}
          onClick={() => void open("reveal")}
        >
          <FolderOpenIcon size={13} aria-hidden="true" />
        </button>
      ) : null}
      {canOpen ? (
        <button
          type="button"
          className="memory-action-button"
          aria-label={t("打开文件")}
          data-tooltip={t("打开文件")}
          onClick={() => void open("default")}
        >
          <SquareArrowOutUpRightIcon size={13} aria-hidden="true" />
        </button>
      ) : null}
      {showCopy ? (
        <button
          type="button"
          className="memory-action-button"
          aria-label={t("复制路径")}
          data-tooltip={t("复制路径")}
          onClick={() => void copyTextWithFeedback(path, toast, "已复制路径")}
        >
          <CopyIcon size={13} aria-hidden="true" />
        </button>
      ) : null}
      {previewOpen ? (
        <MemoryFilePreviewModal
          path={path}
          title={title}
          onClose={() => setPreviewOpen(false)}
        />
      ) : null}
    </div>
  );
}
