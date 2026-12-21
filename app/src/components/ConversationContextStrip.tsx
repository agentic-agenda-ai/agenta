import { conversationContextKey, type ConversationContextRef } from "../lib/conversation-context";
import { externalConversationUrl } from "../lib/conversation-links";
import { t } from "../lib/i18n";
import { interfaceLanguage } from "../lib/preferences";
import "./conversation-context-strip.css";

type ConversationContextStripProps = {
  context: readonly ConversationContextRef[];
  onOpen?: (reference: ConversationContextRef) => void;
  onRemove?: (reference: ConversationContextRef) => void;
  disabled?: boolean;
};

export function ConversationContextStrip({ context, onOpen, onRemove, disabled }: ConversationContextStripProps) {
  if (!context.length) return null;
  const english = interfaceLanguage() === "en";
  const kinds: Record<ConversationContextRef["kind"], string> = {
    path: t("文件"),
    quote: english ? "Quote" : "引用",
    project: t("工作区"),
    thread: t("对话"),
    pr: "PR",
    review: t("代码反馈"),
  };

  return (
    <ul className="conversation-context-strip" aria-label={english ? "Context references" : "上下文引用"}>
      {context.map((reference) => {
        const kind = kinds[reference.kind];
        const detail = reference.kind === "quote" ? reference.text : reference.kind === "path" ? reference.path :
          reference.kind === "pr" ? reference.url : reference.label;
        const label = reference.label || detail.trim().replace(/\s+/g, " ").slice(0, 120) || kind;
        const title = reference.kind === "quote" ? detail.trim().slice(0, 180) : detail;
        const href = reference.kind === "pr" ? externalConversationUrl(reference.url) : undefined;
        const content = <><span className="conversation-context-kind">{kind}</span><span>{label}</span></>;
        return (
          <li key={conversationContextKey(reference)}>
            {onOpen && (reference.kind !== "pr" || href) ? (
              <button type="button" className="conversation-context-source" data-tooltip={title}
                disabled={disabled} onClick={() => onOpen(reference)}>{content}</button>
            ) : href && !disabled ? (
              <a className="conversation-context-source" href={href} target="_blank" rel="noreferrer noopener"
                data-tooltip={title}>{content}</a>
            ) : (
              <span className="conversation-context-source" data-tooltip={title}>{content}</span>
            )}
            {onRemove ? (
              <button type="button" className="conversation-context-remove" disabled={disabled}
                data-tooltip={t("移除 {0}", label)} aria-label={t("移除 {0}", label)} onClick={() => onRemove(reference)}>
                <span aria-hidden="true">×</span>
              </button>
            ) : null}
          </li>
        );
      })}
    </ul>
  );
}
