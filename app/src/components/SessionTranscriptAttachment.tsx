import { useEffect, useRef, useState } from "react";
import { t } from "../lib/i18n";
import { attachmentPreviewType, canPreviewAttachment, decodeTranscriptAttachment } from "../lib/transcriptAttachment";
import type { TranscriptAttachment } from "../lib/timeline";
import { useApp } from "../state";

type AttachmentFile = ReturnType<typeof decodeTranscriptAttachment>;

function downloadAttachment(file: AttachmentFile) {
  const url = URL.createObjectURL(new Blob([file.bytes], { type: "application/octet-stream" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = file.name;
  document.body.append(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function previewImage(file: AttachmentFile): Promise<string | undefined> {
  const type = attachmentPreviewType(file.mimeType, file.bytes);
  if (!type) return;
  const url = URL.createObjectURL(new Blob([file.bytes], { type }));
  const image = new Image();
  image.src = url;
  const decoded = await image.decode().then(() => true, () => false);
  if (decoded && image.naturalWidth * image.naturalHeight <= 16_000_000) return url;
  URL.revokeObjectURL(url);
}

export function SessionTranscriptAttachment({ sessionId, seq, attachment }: {
  sessionId: string;
  seq: number;
  attachment: TranscriptAttachment;
}) {
  const { rpc, toast } = useApp();
  const request = useRef<AbortController>(null);
  const previewUrl = useRef<string>(null);
  const previewButton = useRef<HTMLButtonElement>(null);
  const [previewSrc, setPreviewSrc] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [showPreview, setShowPreview] = useState(false);
  const [downloadOnly, setDownloadOnly] = useState(false);
  const name = attachment.name;

  useEffect(() => () => {
    request.current?.abort();
    if (previewUrl.current) URL.revokeObjectURL(previewUrl.current);
  }, []);

  async function load(action: "preview" | "download") {
    if (request.current) return;
    if (action === "preview" && previewSrc) {
      setShowPreview(true);
      return;
    }

    const pending = new AbortController();
    request.current = pending;
    setBusy(true);
    try {
      let response: unknown;
      try {
        response = await rpc("session.attachment", { sessionId, seq, index: attachment.index });
      } catch {
        // The authenticated RPC client already reports the error.
        return;
      }
      if (pending.signal.aborted) return;

      const file = decodeTranscriptAttachment(response);
      if (action === "download") {
        downloadAttachment(file);
        return;
      }

      const url = await previewImage(file);
      if (pending.signal.aborted) {
        if (url) URL.revokeObjectURL(url);
        return;
      }
      if (!url) {
        setDownloadOnly(true);
        toast(t("此附件仅支持下载。"));
        return;
      }
      previewUrl.current = url;
      setPreviewSrc(url);
      setShowPreview(true);
    } catch {
      if (!pending.signal.aborted) toast(t("无法读取附件「{0}」。", name), "error");
    } finally {
      if (!pending.signal.aborted) {
        request.current = null;
        setBusy(false);
      }
    }
  }

  const previewLabel = t("查看附件 {0}", name);
  const downloadLabel = t("下载附件 {0}", name);

  return (
    <div className="transcript-attachment" aria-busy={busy}>
      {!downloadOnly && canPreviewAttachment(name, attachment.mimeType) ? (
        <button
          ref={previewButton}
          className="transcript-attachment-preview"
          type="button"
          aria-label={previewLabel}
          data-tooltip={previewLabel}
          disabled={busy}
          onClick={() => void load("preview")}
        >
          {previewSrc ? <img className="transcript-attachment-thumb" src={previewSrc} alt="" /> : null}
          <span className="transcript-attachment-name">{name}</span>
        </button>
      ) : <span className="transcript-attachment-name" title={name}>{name}</span>}
      <button
        type="button"
        className="transcript-action"
        aria-label={downloadLabel}
        data-tooltip={downloadLabel}
        disabled={busy}
        onClick={() => void load("download")}
      >
        <span aria-hidden="true">↓</span>
      </button>
      {showPreview ? (
        <dialog
          className="transcript-attachment-dialog"
          aria-label={name}
          ref={(element) => element?.showModal()}
          onClose={() => {
            setShowPreview(false);
            previewButton.current?.focus({ preventScroll: true });
          }}
        >
          <div className="transcript-attachment-caption">{name}</div>
          <img src={previewSrc} alt={name} />
          <form method="dialog">
            <button type="button" disabled={busy} onClick={() => void load("download")}>
              {t("下载附件")}
            </button>
            <button type="submit">{t("关闭")}</button>
          </form>
        </dialog>
      ) : null}
    </div>
  );
}
