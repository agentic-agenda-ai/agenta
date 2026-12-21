import { DownloadIcon, ImageIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { t } from "../lib/i18n";
import { attachmentPreviewType, canPreviewAttachment, decodeTranscriptAttachment } from "../lib/transcriptAttachment";
import type { TranscriptAttachment } from "../lib/timeline";
import { useApp } from "../state";

type AttachmentFile = ReturnType<typeof decodeTranscriptAttachment>;

type CachedPreview = {
  file: AttachmentFile;
  url?: string;
  refs: number;
};

const MAX_CACHED_UNREFERENCED = 48;
const MAX_DECODED_PIXELS = 25_000_000;
const previewCache = new Map<string, CachedPreview>();
const inflightLoads = new Map<string, Promise<CachedPreview>>();

function retainCacheEntry(key: string): CachedPreview | undefined {
  const entry = previewCache.get(key);
  if (!entry) return undefined;
  entry.refs += 1;
  previewCache.delete(key);
  previewCache.set(key, entry);
  return entry;
}

function storeCacheEntry(key: string, file: AttachmentFile, url?: string): CachedPreview {
  const existing = previewCache.get(key);
  if (existing) {
    if (existing.url && existing.url !== url) URL.revokeObjectURL(existing.url);
    existing.file = file;
    existing.url = url;
    existing.refs += 1;
    previewCache.delete(key);
    previewCache.set(key, existing);
    return existing;
  }
  const created: CachedPreview = { file, url, refs: 1 };
  previewCache.set(key, created);
  return created;
}

function releaseCacheEntry(key: string) {
  const entry = previewCache.get(key);
  if (!entry) return;
  entry.refs = Math.max(0, entry.refs - 1);
  if (entry.refs > 0) return;
  let unreferenced = 0;
  for (const candidate of previewCache.values()) {
    if (candidate.refs === 0) unreferenced += 1;
  }
  if (unreferenced <= MAX_CACHED_UNREFERENCED) return;
  for (const [candidateKey, candidate] of previewCache.entries()) {
    if (candidate.refs > 0) continue;
    previewCache.delete(candidateKey);
    if (candidate.url) URL.revokeObjectURL(candidate.url);
    unreferenced -= 1;
    if (unreferenced <= MAX_CACHED_UNREFERENCED) break;
  }
}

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
  if (decoded && image.naturalWidth * image.naturalHeight <= MAX_DECODED_PIXELS) return url;
  URL.revokeObjectURL(url);
}

export function SessionTranscriptAttachment({ sessionId, seq, attachment }: {
  sessionId: string;
  seq: number;
  attachment: TranscriptAttachment;
}) {
  const { rpc, toast } = useApp();
  const cacheKey = `${sessionId}:${seq}:${attachment.index}`;
  const containerRef = useRef<HTMLDivElement>(null);
  const previewButton = useRef<HTMLButtonElement>(null);
  const mounted = useRef(true);
  const retained = useRef(false);
  const [previewSrc, setPreviewSrc] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [showPreview, setShowPreview] = useState(false);
  const [downloadOnly, setDownloadOnly] = useState(false);
  const [shouldAutoLoad, setShouldAutoLoad] = useState(false);
  const name = attachment.name;
  const imageCandidate = !downloadOnly && canPreviewAttachment(name, attachment.mimeType);

  useEffect(() => {
    mounted.current = true;
    const cached = retainCacheEntry(cacheKey);
    if (cached) {
      retained.current = true;
      if (cached.url) setPreviewSrc(cached.url);
      else setDownloadOnly(true);
    }
    return () => {
      mounted.current = false;
      if (retained.current) {
        retained.current = false;
        releaseCacheEntry(cacheKey);
      }
    };
  }, [cacheKey]);

  useEffect(() => {
    if (!imageCandidate || previewSrc || shouldAutoLoad) return;
    const node = containerRef.current;
    if (!node || typeof IntersectionObserver !== "function") {
      setShouldAutoLoad(true);
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setShouldAutoLoad(true);
          observer.disconnect();
        }
      },
      { rootMargin: "200px" },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [imageCandidate, previewSrc, shouldAutoLoad]);

  async function resolveAttachment(quiet: boolean): Promise<CachedPreview | undefined> {
    const existing = previewCache.get(cacheKey);
    if (existing) {
      if (!retained.current) {
        retained.current = true;
        retainCacheEntry(cacheKey);
      }
      return existing;
    }
    let pending = inflightLoads.get(cacheKey);
    if (!pending) {
      pending = (async () => {
        const response = await rpc("session.attachment", { sessionId, seq, index: attachment.index }, { quiet });
        const file = decodeTranscriptAttachment(response);
        const url = await previewImage(file);
        const entry = storeCacheEntry(cacheKey, file, url);
        // Balance initial store ref (refs=1) against component ownership below.
        entry.refs = 0;
        return entry;
      })();
      inflightLoads.set(cacheKey, pending);
      void pending.finally(() => {
        if (inflightLoads.get(cacheKey) === pending) inflightLoads.delete(cacheKey);
      });
    }
    const resolved = await pending;
    if (mounted.current && !retained.current) {
      retained.current = true;
      retainCacheEntry(cacheKey);
    }
    return resolved;
  }

  useEffect(() => {
    if (!shouldAutoLoad || !imageCandidate || previewSrc) return;
    let active = true;
    void resolveAttachment(true)
      .then((entry) => {
        if (!active || !entry) return;
        if (entry.url) setPreviewSrc(entry.url);
        else setDownloadOnly(true);
      })
      .catch(() => {
        // Auto thumbnail fetches stay silent; manual clicks retry and report errors.
      });
    return () => {
      active = false;
    };
  }, [shouldAutoLoad, imageCandidate, previewSrc, cacheKey]);

  async function load(action: "preview" | "download") {
    if (action === "preview" && previewSrc) {
      setShowPreview(true);
      return;
    }
    if (busy) return;
    setBusy(true);
    try {
      const entry = await resolveAttachment(false);
      if (!mounted.current || !entry) return;
      if (action === "download") {
        downloadAttachment(entry.file);
        return;
      }
      if (!entry.url) {
        setDownloadOnly(true);
        toast(t("此附件仅支持下载。"));
        return;
      }
      setPreviewSrc(entry.url);
      setShowPreview(true);
    } catch {
      if (mounted.current) toast(t("无法读取附件「{0}」。", name), "error");
    } finally {
      if (mounted.current) setBusy(false);
    }
  }

  const previewLabel = t("查看附件 {0}", name);
  const downloadLabel = t("下载附件 {0}", name);

  return (
    <div
      ref={containerRef}
      className={`transcript-attachment${imageCandidate ? " is-image" : ""}`}
      aria-busy={busy}
    >
      {imageCandidate ? (
        <>
          <button
            ref={previewButton}
            className="transcript-attachment-card"
            type="button"
            aria-label={previewLabel}
            data-tooltip={previewLabel}
            disabled={busy && !previewSrc}
            onClick={() => void load("preview")}
          >
            {previewSrc ? (
              <img className="transcript-attachment-card-img" src={previewSrc} alt={name} />
            ) : (
              <span className="transcript-attachment-placeholder" aria-hidden="true">
                <ImageIcon className="size-4" />
                <span className="transcript-attachment-placeholder-name">{name}</span>
              </span>
            )}
          </button>
          <button
            type="button"
            className="transcript-attachment-card-download"
            aria-label={downloadLabel}
            data-tooltip={downloadLabel}
            disabled={busy}
            onClick={() => void load("download")}
          >
            <DownloadIcon className="size-3.5" aria-hidden="true" />
          </button>
        </>
      ) : (
        <>
          <span className="transcript-attachment-name" data-tooltip={name} data-tooltip-overflow="">{name}</span>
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
        </>
      )}
      {showPreview ? (
        <dialog
          className="transcript-attachment-dialog"
          aria-label={name}
          ref={(element) => {
            if (element && !element.open) element.showModal();
          }}
          onClick={(event) => {
            if (event.target === event.currentTarget) event.currentTarget.close();
          }}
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
