import { useEffect, useId, useMemo, useState } from "react";
import { t } from "../lib/i18n";
import type { ConversationSearchHit, Session } from "../protocol";
import { useApp } from "../state";
import { ResizableDialog } from "./ui";
import "./ConversationFeatures.css";

export type MessageTarget = { sessionId: string; seq?: number };

export function parseMessageLink(text: string): MessageTarget | undefined {
  const match = /^agenta:\/\/(?:session|conversation|message|chat)\/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})(?:\?seq=(\d+)|\/(\d+)|#(?:message-|m)?(\d+))?\/?$/i.exec(text.trim());
  if (!match) return;
  const message = match[2] ?? match[3] ?? match[4];
  const seq = message === undefined ? undefined : Number(message);
  if (seq !== undefined && (!Number.isSafeInteger(seq) || seq <= 0)) return;
  return { sessionId: match[1].toLowerCase(), seq };
}

export function openMessage(target: MessageTarget) {
  window.dispatchEvent(new CustomEvent<MessageTarget>("agenta:open-message", { detail: target }));
}

export function ConversationSearch({ sessions, close, open }: {
  sessions: Session[];
  close: () => void;
  open: (target: MessageTarget) => void;
}) {
  const { rpc, connection } = useApp();
  const [query, setQuery] = useState("");
  const [data, setData] = useState<{ query: string; hits: ConversationSearchHit[] }>();
  const [index, setIndex] = useState(0);
  const listId = useId();
  const labelId = useId();
  const trimmed = query.trim();
  const link = parseMessageLink(trimmed);
  const linkMatch = link ? sessions.find((session) => session.id === link.sessionId) : undefined;

  useEffect(() => {
    if (!trimmed || connection !== "online" || parseMessageLink(trimmed)) return;
    let current = true;
    const timer = window.setTimeout(() => {
      void rpc<ConversationSearchHit[]>("session.search", { query: trimmed }).then((hits) => {
        if (current) setData({ query: trimmed, hits });
      }).catch(() => { if (current) setData({ query: trimmed, hits: [] }); });
    }, 180);
    return () => { current = false; window.clearTimeout(timer); };
  }, [trimmed, connection, rpc]);

  const recent = useMemo(() => sessions.slice(0, 10).map((session): ConversationSearchHit => ({
    sessionId: session.id, title: session.title, seq: null, excerpt: "",
  })), [sessions]);
  const hits = linkMatch ? [{ sessionId: linkMatch.id, seq: link?.seq ?? null, title: linkMatch.title, excerpt: "" }]
    : link ? [] : trimmed ? data?.query === trimmed ? data.hits : [] : recent;
  const selected = Math.min(index, Math.max(hits.length - 1, 0));

  function pick(hit: ConversationSearchHit) {
    open({ sessionId: hit.sessionId, seq: hit.seq ?? undefined });
    close();
  }

  return (
    <div className="modal-backdrop" onMouseDown={close}>
      <ResizableDialog className="conversation-search-dialog" role="dialog" aria-modal aria-labelledby={labelId}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing || event.keyCode === 229) return;
          if (event.key === "Escape") { event.preventDefault(); close(); }
        }}>
        <label id={labelId} className="sr-only" htmlFor={`${listId}-input`}>{t("搜索对话")}</label>
        <input id={`${listId}-input`} className="input" role="combobox" autoFocus autoComplete="off"
          aria-expanded aria-controls={listId} aria-autocomplete="list"
          aria-activedescendant={hits.length ? `${listId}-${selected}` : undefined}
          placeholder={t("搜索对话标题或消息，也可粘贴消息链接")}
          value={query}
          onChange={(event) => { setQuery(event.target.value); setIndex(0); }}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing || event.keyCode === 229 || !hits.length) return;
            if (event.key === "ArrowDown" || event.key === "ArrowUp") {
              event.preventDefault();
              const next = (selected + (event.key === "ArrowDown" ? 1 : hits.length - 1)) % hits.length;
              setIndex(next);
              document.getElementById(`${listId}-${next}`)?.scrollIntoView({ block: "nearest" });
            }
            if (event.key === "Enter") { event.preventDefault(); pick(hits[selected]); }
          }} />
        <ul className="conversation-search-results" id={listId} role="listbox" aria-labelledby={labelId}>
          {hits.map((hit, position) => (
            <li key={`${hit.sessionId}:${hit.seq ?? "title"}`} id={`${listId}-${position}`} role="option"
              aria-selected={position === selected} onMouseEnter={() => setIndex(position)}
              onMouseDown={(event) => event.preventDefault()} onClick={() => pick(hit)}>
              <strong>{hit.title}</strong>
              {hit.excerpt ? <span>{hit.excerpt}</span> : null}
            </li>
          ))}
        </ul>
        {hits.length === 0 ? <p className="dim" role="status">{
          connection !== "online" ? t("连接恢复后可搜索")
            : link || !trimmed || data?.query === trimmed ? t("没有匹配的对话") : t("正在搜索…")
        }</p> : null}
      </ResizableDialog>
    </div>
  );
}
