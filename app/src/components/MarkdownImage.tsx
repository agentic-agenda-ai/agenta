import { createContext, useContext, useState } from "react";
import { conversationFileTarget, type KnownArtifactMatcher } from "../lib/conversation-links";
import { t } from "../lib/i18n";
import type { ArtifactSource } from "../protocol";

export type MarkdownDocumentContext = {
  mode: "chat" | "artifact" | "external";
  sessionId?: string;
  source?: ArtifactSource;
  documentPath?: string;
  onOpenFile?: (path: string) => void;
  knownArtifacts?: KnownArtifactMatcher;
};

export const DocumentSession = createContext<string | undefined>(undefined);
export const AssetEndpoint = createContext<{ port: number; token: string } | undefined>(undefined);

export function assetUrl(endpoint: React.ContextType<typeof AssetEndpoint>, doc: MarkdownDocumentContext, path: string) {
  if (doc.mode === "external" || !endpoint?.port || !endpoint.token || !doc.sessionId || !path) return;
  // Encode dot segments together with the slash. Chromium strips literal
  // ../ segments before the daemon gets a chance to apply the document base.
  const encoded = path.startsWith("/") || path.startsWith("file:") || path.split("/").includes("..")
    ? encodeURIComponent(path) : path.split("/").map(encodeURIComponent).join("/");
  const query = new URLSearchParams({ token: endpoint.token });
  if (doc.documentPath) query.set("basePath", doc.documentPath);
  return `http://127.0.0.1:${endpoint.port}/artifacts/${encodeURIComponent(doc.sessionId)}/${doc.source ?? "workspace"}/${encoded}?${query}`;
}

type ImageProps = {
  src: string; alt: string; title?: string; width?: number; height?: number;
  doc: MarkdownDocumentContext; standalone?: boolean; linked?: boolean;
};

export function MarkdownImage(props: ImageProps) {
  const endpoint = useContext(AssetEndpoint);
  const { src, doc } = props;
  const local = props.standalone ? src : conversationFileTarget(src, true);
  const url = local && assetUrl(endpoint, doc, local);
  return <ImageContent key={url || src} {...props} local={local} url={url} />;
}

function ImageContent({ doc, src, alt, title, local, url, width, height, linked, standalone }:
  ImageProps & { local?: string; url?: string }) {
  const [consent, setConsent] = useState(false);
  const [failed, setFailed] = useState(false);
  const [zoom, setZoom] = useState(false);
  const [copied, setCopied] = useState(false);
  const external = /^https:\/\/[^/\s]/i.test(src);
  const target = external && consent ? src : url;
  if (external && !consent && !linked) {
    return <span className="md-image-notice" data-tooltip={src}>
      {alt || t("外部图片")}
      <button type="button" onClick={() => setConsent(true)}>{t("加载外部图片")}</button>
    </span>;
  }
  if (!target || failed) {
    if (linked) return <span>{alt || src}</span>;
    if (doc.mode === "external" && local && doc.onOpenFile) {
      return <button type="button" className="conversation-file-link" data-tooltip={local}
        onClick={() => doc.onOpenFile?.(local)}>{t("打开文件")} · {alt || src}</button>;
    }
    if (!url && !doc.sessionId && local && doc.onOpenFile) {
      return <button type="button" className="conversation-file-link" onClick={() => doc.onOpenFile?.(local)}>{alt || src}</button>;
    }
    return <span role="status" className="md-image-notice">
      <span>{alt} · {t("图片不可用，请检查路径或访问范围")}</span>
      <code>{src}</code>
      <button type="button" onClick={() => void navigator.clipboard.writeText(src).then(() => setCopied(true), () => setCopied(false))}>
        {copied ? t("已复制") : t("复制路径")}
      </button>
      {local && doc.onOpenFile && <button type="button" onClick={() => doc.onOpenFile?.(local)}>{t("打开文件")}</button>}
    </span>;
  }
  const img = <img className={standalone ? "conversation-artifact-image" : "md-inline-image"}
    crossOrigin={external ? undefined : "anonymous"} referrerPolicy="no-referrer" loading="lazy"
    alt={alt} data-tooltip={title} width={width} height={height} onError={() => setFailed(true)} src={target} />;
  if (linked) return img;
  return <span className="md-figure" role="figure" aria-label={alt || title}>
    <button type="button" className="md-image-view" onClick={() => {
      if (!standalone && local && doc.onOpenFile) doc.onOpenFile(local);
      else setZoom(true);
    }}>{img}</button>
    {title && <span className="md-image-caption">{title}</span>}
    {zoom && <dialog className="md-image-zoom" ref={node => { if (node && !node.open) node.showModal(); }}
      onClose={() => setZoom(false)} onClick={event => event.currentTarget.close()}>
      <img alt={alt} crossOrigin={external ? undefined : "anonymous"} referrerPolicy="no-referrer" src={target} />
    </dialog>}
  </span>;
}
