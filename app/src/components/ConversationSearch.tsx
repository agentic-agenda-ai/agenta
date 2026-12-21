import { XIcon } from "lucide-react";
import { Fragment, useId, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { t } from "../lib/i18n";
import { findThreadText } from "../lib/thread-find";
import type { Session } from "../protocol";
import { useApp } from "../state";
import { ModalBackdrop, ResizableDialog } from "./ui";
import { conversationSearchPhrase, useConversationMessageSearch } from "./useConversationMessageSearch";
import "./ConversationFeatures.css";
import "./conversation-navigation.css";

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

type SearchResult = { session: Session; seq?: number; excerpt?: string };
type SearchGroup = { label: string; results: SearchResult[] };

const resultKey = ({ session, seq }: SearchResult) => `${session.id}:${seq ?? "title"}`;
const sessionTitle = (session: Session) => session.title.trim() || t("未命名会话");

function HighlightedMatch({ text, phrase }: { text: string; phrase: string }) {
  const matches = findThreadText(text, phrase);
  let end = 0;
  return <>{matches.map(({ offset, length }) => {
    const before = text.slice(end, offset);
    end = offset + length;
    return <Fragment key={offset}>{before}<mark>{text.slice(offset, end)}</mark></Fragment>;
  })}{text.slice(end)}</>;
}

export function ConversationSearch({ sessions, close, open }: {
  sessions: Session[];
  close: () => void;
  open: (target: MessageTarget) => void;
}) {
  const { bootstrap, connection } = useApp();
  const [query, setQuery] = useState("");
  const [composing, setComposing] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [activeResultKey, setActiveResultKey] = useState<string>();
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const returnFocus = useRef(document.activeElement instanceof HTMLElement ? document.activeElement : null);
  const listId = useId();
  const labelId = useId();
  const trimmed = query.trim();
  const link = parseMessageLink(trimmed);
  const linkInput = /^agenta:\/\/(?:session|conversation|message|chat)(?:[/?#]|$)/i.test(trimmed);
  const available = useMemo(() => new Map(sessions.filter(({ status }) => status !== "archived")
    .map((session) => [session.id, session])), [sessions]);
  const targetSession = available.get(link?.sessionId ?? trimmed.toLowerCase());
  const phrase = linkInput || targetSession ? "" : conversationSearchPhrase(trimmed);
  const hits = useConversationMessageSearch(trimmed, phrase && !composing ? "palette" : undefined, attempt);
  const workspaces = useMemo(() => new Map(bootstrap?.workspaces.map(({ id, name }) => [id, name])), [bootstrap?.workspaces]);
  const todos = useMemo(() => new Map(bootstrap?.todos.map(({ id, title }) => [id, title])), [bootstrap?.todos]);
  const groups: SearchGroup[] = [];
  if (targetSession) {
    groups.push({ label: t(link ? "会话链接" : "会话 ID"), results: [{ session: targetSession, seq: link?.seq }] });
  } else if (!trimmed) {
    const pinned: SearchResult[] = [];
    const recent: SearchResult[] = [];
    for (const session of available.values()) {
      (session.sidebar?.pinned ? pinned : recent).push({ session });
    }
    groups.push(
      { label: t("已置顶"), results: pinned.slice(0, 10) },
      { label: t("最近对话"), results: recent.slice(0, Math.max(0, 10 - pinned.length)) },
    );
  } else if (phrase) {
    const titles = [...available.values()].flatMap((session) => {
      const title = sessionTitle(session);
      const match = findThreadText(title, phrase)[0];
      if (!match) return [];
      const rank = match.length === title.length ? 0 : match.offset === 0 ? 1 : 2;
      return [{ session, rank }];
    }).sort((a, b) => a.rank - b.rank).slice(0, 12);
    const messages = new Map<string, SearchResult>();
    for (const { sessionId, seq, excerpt } of hits ?? []) {
      const session = available.get(sessionId);
      if (!session || seq === null) continue;
      const result = { session, seq, excerpt };
      const key = resultKey(result);
      if (!messages.has(key)) messages.set(key, result);
    }
    groups.push({ label: t("匹配的对话"), results: titles }, { label: t("匹配的消息"), results: [...messages.values()] });
  }
  const results = groups.flatMap((group) => group.results);
  const selected = results.find((result) => resultKey(result) === activeResultKey) ?? results[0];
  const resultId = (result: SearchResult) => `${listId}-${encodeURIComponent(resultKey(result))}`;
  const failed = !!phrase && hits === null;
  let feedback = "";
  if (!composing) {
    if (linkInput && !targetSession) {
      feedback = t(link ? "找不到这段对话，可能已归档" : "无效的会话或消息链接");
    } else if (phrase && connection !== "online") {
      feedback = t("连接恢复后可搜索消息");
    } else if (failed) {
      feedback = t("消息搜索失败");
    } else if (phrase && hits === undefined) {
      feedback = t("正在搜索…");
    } else if (!results.length) {
      feedback = t(trimmed ? "没有匹配的对话" : "还没有对话");
    }
  }

  function changeQuery(value: string) {
    setQuery(value);
    setActiveResultKey(undefined);
    if (list.current) list.current.scrollTop = 0;
  }

  function clearQuery() {
    changeQuery("");
    input.current?.focus();
  }

  function pick({ session, seq }: SearchResult) {
    open({ sessionId: session.id, seq });
    close();
  }

  function handleSearchKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (composing || event.nativeEvent.isComposing || event.keyCode === 229) {
      event.stopPropagation();
      return;
    }
    if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
    if (event.key === "Escape" && query) {
      event.preventDefault();
      if (!event.repeat) clearQuery();
      return;
    }
    if (!selected || event.target !== input.current) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const offset = event.key === "ArrowDown" ? 1 : -1;
      const next = results[(results.indexOf(selected) + offset + results.length) % results.length];
      setActiveResultKey(resultKey(next));
      document.getElementById(resultId(next))?.scrollIntoView({ block: "nearest" });
    } else if (event.key === "Enter") {
      event.preventDefault();
      if (!event.repeat) pick(selected);
    }
  }

  return (
    <ModalBackdrop onClose={close} initialFocus='input[role="combobox"]' returnFocus={returnFocus}>
      <ResizableDialog className="conversation-search-dialog" role="dialog" aria-modal aria-labelledby={labelId}>
        <div className="conversation-search-content" onKeyDown={handleSearchKeyDown}>
          <label id={labelId} className="sr-only" htmlFor={`${listId}-input`}>{t("搜索对话")}</label>
          <div className="conversation-search-input">
            <input ref={input} id={`${listId}-input`} className="input" role="combobox" autoComplete="off"
              aria-expanded={results.length > 0} aria-controls={listId} aria-autocomplete="list"
              aria-activedescendant={selected ? resultId(selected) : undefined}
              placeholder={t("搜索对话标题或消息，也可粘贴消息链接")}
              value={query}
              onChange={(event) => changeQuery(event.target.value)}
              onCompositionStart={() => setComposing(true)}
              onCompositionEnd={() => setComposing(false)}
              onBlur={() => setComposing(false)} />
            {query ? <button type="button" className="conversation-search-clear" aria-label={t("清除搜索")}
              data-tooltip={t("清除搜索")} onClick={clearQuery}><XIcon aria-hidden="true" size={14} /></button> : null}
          </div>
          <div ref={list} className="conversation-search-results" id={listId} role="listbox" aria-labelledby={labelId} hidden={!results.length}>
            {groups.filter((group) => group.results.length).map(({ label, results }) => (
              <div role="group" aria-label={label} key={label}>
                <div className="conversation-search-group-label" aria-hidden="true">{label}</div>
                {results.map((result) => {
                  const { session, excerpt } = result;
                  const key = resultKey(result);
                  const workspace = session.workspaceId ? workspaces.get(session.workspaceId) : t("临时工作区");
                  const todo = session.todoId ? todos.get(session.todoId) ?? "Todo" : undefined;
                  const context = [workspace, todo].filter(Boolean).join(" · ");
                  return <div key={key} id={resultId(result)} role="option" aria-selected={result === selected}
                    onPointerMove={() => setActiveResultKey(key)}
                    onMouseDown={(event) => event.preventDefault()} onClick={() => pick(result)}>
                    <div className="conversation-search-result-heading">
                      <strong dir="auto"><HighlightedMatch text={sessionTitle(session)} phrase={phrase} /></strong>
                      {context ? <span dir="auto" data-tooltip={context}>{context}</span> : null}
                    </div>
                    {excerpt ? <span className="conversation-search-result-excerpt" dir="auto">
                      <HighlightedMatch text={excerpt} phrase={phrase} />
                    </span> : null}
                  </div>;
                })}
              </div>
            ))}
          </div>
          <div className="conversation-search-feedback-row">
            <p role="status">{feedback}</p>
            {failed ? <button type="button" className="ghost-button" onClick={() => {
              setAttempt((current) => current + 1);
              input.current?.focus();
            }}>{t("重试")}</button> : null}
          </div>
        </div>
      </ResizableDialog>
    </ModalBackdrop>
  );
}
