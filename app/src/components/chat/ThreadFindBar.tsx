import { ChevronDownIcon, ChevronUpIcon, XIcon } from "lucide-react";
import { useEffect, useRef, useState, type KeyboardEvent, type RefObject } from "react";
import { t } from "../../lib/i18n";
import { cn } from "../../lib/cn";
import { collectThreadFindMatches, threadFindTextSelector, type ThreadFindMatch } from "../../lib/thread-find";
import { Button } from "../t3-ui/button";
import { Input } from "../t3-ui/input";

const THREAD_FIND_HIGHLIGHT_NAME = "t3-thread-find";
const THREAD_FIND_ACTIVE_HIGHLIGHT_NAME = "t3-thread-find-active";
type Selection = { matches: ThreadFindMatch[]; index: number };
const activeSearches = new WeakMap<Document, Map<symbol, Selection>>();

function paintHighlights(document: Document, owner: symbol, selection?: Selection) {
  const view = document.defaultView;
  if (!view?.CSS?.highlights || !view.Highlight) return;
  let scopes = activeSearches.get(document);
  if (!scopes) activeSearches.set(document, (scopes = new Map()));
  if (selection?.matches.length) scopes.set(owner, selection);
  else scopes.delete(owner);

  const all = new view.Highlight();
  const selected = new view.Highlight();
  selected.priority = 1;
  for (const { matches, index } of scopes.values()) {
    for (const match of matches) all.add(match.range);
    if (matches[index]) selected.add(matches[index].range);
  }
  const registry = view.CSS.highlights;
  if (all.size) registry.set(THREAD_FIND_HIGHLIGHT_NAME, all);
  else registry.delete(THREAD_FIND_HIGHLIGHT_NAME);
  if (selected.size) registry.set(THREAD_FIND_ACTIVE_HIGHLIGHT_NAME, selected);
  else registry.delete(THREAD_FIND_ACTIVE_HIGHLIGHT_NAME);
}

function searchTextChanged(record: MutationRecord) {
  const element = record.target instanceof Element ? record.target : record.target.parentElement;
  if (element?.closest(threadFindTextSelector)) return true;
  return [...record.addedNodes, ...record.removedNodes].some((node) =>
    node instanceof Element && (node.matches(threadFindTextSelector) || node.querySelector(threadFindTextSelector)));
}

function firstMatchFromViewport(matches: ThreadFindMatch[], container: HTMLElement) {
  const top = container.getBoundingClientRect().top;
  return Math.max(0, matches.findIndex(({ range }) => range.getBoundingClientRect().bottom > top));
}

function revealRange(container: HTMLElement, range: Range) {
  const ancestors: HTMLElement[] = [];
  for (let element = range.startContainer.parentElement; element && element !== container; element = element.parentElement) {
    ancestors.unshift(element);
  }
  for (const element of ancestors) {
    if (element instanceof HTMLDetailsElement && !element.open) element.open = true;
    if (element.hasAttribute("data-thread-find-fold") &&
        range.getBoundingClientRect().bottom > element.getBoundingClientRect().bottom) {
      element.dispatchEvent(new Event("beforematch"));
    }
  }
}

interface ThreadFindBarProps {
  open: boolean;
  containerRef: RefObject<HTMLElement | null>;
  focusRequestId: number;
  scopeKey?: string;
  onClose: () => void;
}

export function ThreadFindBar({
  open,
  containerRef,
  focusRequestId,
  scopeKey,
  onClose,
}: ThreadFindBarProps) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  const [searchText, setSearchText] = useState("");
  const [counter, setCounter] = useState({ count: 0, index: 0 });
  const [announcement, setAnnouncement] = useState("");
  const selection = useRef<Selection | undefined>(undefined);
  const observerFrame = useRef(0);
  const scrollFrame = useRef(0);
  const owner = useRef(Symbol());
  const composing = useRef(false);

  useEffect(() => {
    if (!open) return;
    const beforeFind = document.activeElement;
    return () => {
      if (beforeFind instanceof HTMLElement && beforeFind.isConnected) {
        beforeFind.focus({ preventScroll: true });
      } else {
        containerRef.current?.querySelector<HTMLElement>(".event-log")?.focus({ preventScroll: true });
      }
    };
  }, [containerRef, open]);

  useEffect(() => {
    if (!open) return;
    const frame = requestAnimationFrame(() => {
      inputRef.current?.focus();
      inputRef.current?.select();
    });
    return () => cancelAnimationFrame(frame);
  }, [open, focusRequestId]);

  function selectMatch(container: HTMLElement, value: Selection, navigate: boolean) {
    selection.current = value;
    const { matches, index } = value;
    paintHighlights(container.ownerDocument, owner.current, value);
    setCounter((current) => current.count === matches.length && current.index === index
      ? current : { count: matches.length, index });
    if (!navigate) return;
    setAnnouncement(matches.length
      ? t("第 {0} 个匹配，共 {1} 个", index + 1, matches.length)
      : searchText ? t("没有匹配的消息") : "");
    cancelAnimationFrame(scrollFrame.current);
    const range = matches[index]?.range;
    if (!range) return;
    const log = range.startContainer.parentElement?.closest<HTMLElement>(".event-log");
    if (!log) return;
    revealRange(log, range);
    scrollFrame.current = requestAnimationFrame(() => {
      const rect = range.getBoundingClientRect();
      const viewport = log.getBoundingClientRect();
      log.scrollTop += rect.top + rect.height / 2 - viewport.top - viewport.height / 2;
    });
  }

  useEffect(() => {
    const root = containerRef.current;
    if (!open || !root) return;
    const workspace = root;
    const painter = owner.current;
    function refresh(navigate: boolean) {
      const log = workspace.querySelector<HTMLElement>(".event-log");
      const matches = log ? collectThreadFindMatches(log, searchText) : [];
      const previous = selection.current;
      const active = previous?.matches[previous.index];
      const retained = active ? matches.findIndex(({ row, occurrence }) => row === active.row && occurrence === active.occurrence) : -1;
      const index = navigate || !active ? (log ? firstMatchFromViewport(matches, log) : 0)
        : retained >= 0 ? retained : Math.min(previous?.index ?? 0, Math.max(0, matches.length - 1));
      selectMatch(workspace, { matches, index }, navigate);
    }
    refresh(true);
    const observer = new MutationObserver((records) => {
      if (!records.some(searchTextChanged)) return;
      cancelAnimationFrame(observerFrame.current);
      observerFrame.current = requestAnimationFrame(() => refresh(false));
    });
    if (searchText) observer.observe(root, { subtree: true, childList: true, characterData: true });
    return () => {
      observer.disconnect();
      cancelAnimationFrame(observerFrame.current);
      cancelAnimationFrame(scrollFrame.current);
      selection.current = undefined;
      paintHighlights(root.ownerDocument, painter);
    };
  }, [open, searchText, scopeKey, containerRef]);

  function stepMatch(delta: 1 | -1) {
    const current = selection.current;
    const root = containerRef.current;
    if (!current?.matches.length || !root) return;
    const { matches, index } = current;
    selectMatch(root, { matches, index: (index + delta + matches.length) % matches.length }, true);
  }

  if (!open) return null;

  const hasQuery = searchText.length > 0;
  const noResults = hasQuery && counter.count === 0;
  const label = hasQuery ? (counter.count === 0 ? "0/0" : `${counter.index + 1}/${counter.count}`) : "";
  const navigationDisabled = counter.count === 0;

  const handleKeyDown = (event: KeyboardEvent) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      onClose();
    } else if (event.key === "Enter" && event.target === inputRef.current) {
      event.preventDefault();
      event.stopPropagation();
      stepMatch(event.shiftKey ? -1 : 1);
    }
  };

  return (
    <div
      data-thread-find-bar=""
      className="absolute top-3 right-3 z-40 w-[min(296px,calc(100%-24px))] transition-opacity duration-150 ease-out starting:opacity-0"
    >
      <div
        role="search"
        aria-label={t("在会话中查找")}
        onContextMenu={(event) => event.stopPropagation()}
        onKeyDown={handleKeyDown}
        className="dropdown-glass flex h-9 w-full items-center gap-1 rounded-xl px-2.5 text-popover-foreground shadow-[0_12px_32px_-12px_rgb(0_0_0/55%)]"
      >
        <Input
          ref={inputRef}
          type="search"
          size="sm"
          unstyled
          value={query}
          aria-label={t("在会话中查找")}
          placeholder={t("在会话中查找")}
          maxLength={200}
          spellCheck={false}
          autoComplete="off"
          onCompositionStart={() => { composing.current = true; }}
          onCompositionEnd={(event) => {
            composing.current = false;
            setSearchText(event.currentTarget.value.trim());
          }}
          onChange={(event) => {
            setQuery(event.target.value);
            if (!composing.current) setSearchText(event.target.value.trim());
          }}
          className="min-w-0 flex-1 bg-transparent text-xs [&_input]:h-7 [&_input]:px-0 [&_input]:leading-7"
        />
        {label ? (
          <span
            aria-hidden="true"
            className={cn(
              "min-w-9 text-center text-xs tabular-nums",
              noResults ? "text-destructive" : "text-muted-foreground",
            )}
          >
            {label}
          </span>
        ) : null}
        <span className="sr-only" aria-live="polite">{announcement}</span>
        <Button
          size="icon-xs"
          variant="ghost"
          aria-label={t("上一个匹配")}
          disabled={navigationDisabled}
          onClick={() => stepMatch(-1)}
        >
          <ChevronUpIcon />
        </Button>
        <Button
          size="icon-xs"
          variant="ghost"
          aria-label={t("下一个匹配")}
          disabled={navigationDisabled}
          onClick={() => stepMatch(1)}
        >
          <ChevronDownIcon />
        </Button>
        <Button
          size="icon-xs"
          variant="ghost"
          aria-label={t("关闭查找")}
          onClick={onClose}
        >
          <XIcon />
        </Button>
      </div>
    </div>
  );
}
