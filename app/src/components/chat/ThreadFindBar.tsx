import { ChevronDownIcon, ChevronUpIcon, XIcon } from "lucide-react";
import { useCallback, useEffect, useRef, useState, type KeyboardEvent, type RefObject } from "react";
import { t } from "../../lib/i18n";
import { cn } from "../../lib/cn";
import { Button } from "../t3-ui/button";
import { Input } from "../t3-ui/input";

const THREAD_FIND_HIGHLIGHT_NAME = "t3-thread-find";
const THREAD_FIND_ACTIVE_HIGHLIGHT_NAME = "t3-thread-find-active";
const FIND_TEXT_SELECTOR = "[data-thread-find-text]";
const FIND_IGNORE_SELECTOR = "[data-thread-find-ignore], [role='toolbar']";

function collectRanges(container: HTMLElement, query: string): Range[] {
  const needle = query.trim().toLocaleLowerCase();
  if (!needle) return [];
  const doc = container.ownerDocument;
  const scopes = container.querySelectorAll(FIND_TEXT_SELECTOR);
  const roots = scopes.length > 0 ? Array.from(scopes) : [container];
  const ranges: Range[] = [];

  for (const scope of roots) {
    if (scope !== container && scope.parentElement?.closest(FIND_TEXT_SELECTOR)) continue;
    const walker = doc.createTreeWalker(scope, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        const el = node.parentElement;
        if (!el || el.closest(FIND_IGNORE_SELECTOR) || el.closest("svg")) {
          return NodeFilter.FILTER_REJECT;
        }
        return node.nodeValue ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP;
      },
    });
    let node: Node | null;
    while ((node = walker.nextNode())) {
      const value = node.nodeValue ?? "";
      const lower = value.toLocaleLowerCase();
      let offset = lower.indexOf(needle);
      while (offset !== -1) {
        const range = doc.createRange();
        range.setStart(node, offset);
        range.setEnd(node, offset + needle.length);
        ranges.push(range);
        offset = lower.indexOf(needle, offset + needle.length);
      }
    }
  }
  return ranges;
}

function paintHighlights(ranges: Range[], activeIndex: number) {
  const registry = (globalThis as { CSS?: { highlights?: Map<string, unknown> } }).CSS?.highlights;
  const HighlightCtor = (globalThis as { Highlight?: new (...ranges: Range[]) => unknown }).Highlight;
  if (!registry || !HighlightCtor) return;
  registry.delete(THREAD_FIND_HIGHLIGHT_NAME);
  registry.delete(THREAD_FIND_ACTIVE_HIGHLIGHT_NAME);
  if (ranges.length === 0) return;
  registry.set(THREAD_FIND_HIGHLIGHT_NAME, new HighlightCtor(...ranges));
  const active = ranges[activeIndex];
  if (active) {
    registry.set(THREAD_FIND_ACTIVE_HIGHLIGHT_NAME, new HighlightCtor(active));
  }
}

export function clearThreadFindHighlights() {
  const registry = (globalThis as { CSS?: { highlights?: Map<string, unknown> } }).CSS?.highlights;
  if (!registry) return;
  registry.delete(THREAD_FIND_HIGHLIGHT_NAME);
  registry.delete(THREAD_FIND_ACTIVE_HIGHLIGHT_NAME);
}

interface ThreadFindBarProps {
  open: boolean;
  containerRef: RefObject<HTMLElement | null>;
  focusRequestId: number;
  revision?: number | string;
  onClose: () => void;
}

export function ThreadFindBar({
  open,
  containerRef,
  focusRequestId,
  revision,
  onClose,
}: ThreadFindBarProps) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  const [matchCount, setMatchCount] = useState(0);
  const [activeIndex, setActiveIndex] = useState(0);
  const rangesRef = useRef<Range[]>([]);

  const scrollRangeIntoView = useCallback((range: Range | undefined) => {
    if (!range) return;
    const el = range.startContainer.parentElement;
    if (!el) return;
    const hiddenFold = el.closest("details:not([open])") as HTMLDetailsElement | null;
    if (hiddenFold) hiddenFold.open = true;
    el.scrollIntoView({ block: "center", behavior: "smooth" });
  }, []);

  useEffect(() => {
    if (!open) {
      rangesRef.current = [];
      clearThreadFindHighlights();
      return;
    }
    requestAnimationFrame(() => {
      inputRef.current?.focus();
      inputRef.current?.select();
    });
  }, [open, focusRequestId]);

  useEffect(() => {
    if (!open || !containerRef.current) {
      rangesRef.current = [];
      setMatchCount(0);
      clearThreadFindHighlights();
      return;
    }
    const ranges = collectRanges(containerRef.current, query);
    rangesRef.current = ranges;
    const boundedIndex = ranges.length > 0 ? Math.min(activeIndex, ranges.length - 1) : 0;
    setMatchCount(ranges.length);
    if (boundedIndex !== activeIndex) setActiveIndex(boundedIndex);
    paintHighlights(ranges, boundedIndex);
  }, [open, query, activeIndex, containerRef, revision]);

  useEffect(() => () => clearThreadFindHighlights(), []);

  const stepMatch = useCallback(
    (delta: 1 | -1) => {
      const ranges = rangesRef.current;
      if (ranges.length === 0) return;
      const next = (activeIndex + delta + ranges.length) % ranges.length;
      setActiveIndex(next);
      paintHighlights(ranges, next);
      scrollRangeIntoView(ranges[next]);
    },
    [activeIndex, scrollRangeIntoView],
  );

  if (!open) return null;

  const hasQuery = query.trim().length > 0;
  const noResults = hasQuery && matchCount === 0;
  const label = hasQuery ? (matchCount === 0 ? "0/0" : `${activeIndex + 1}/${matchCount}`) : "";
  const navigationDisabled = matchCount === 0;

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      onClose();
    } else if (event.key === "Enter") {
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
          onChange={(event) => {
            setQuery(event.target.value);
            setActiveIndex(0);
          }}
          onKeyDown={handleKeyDown}
          className="min-w-0 flex-1 bg-transparent text-xs [&_input]:h-7 [&_input]:px-0 [&_input]:leading-7"
        />
        {label ? (
          <span
            aria-live="polite"
            className={cn(
              "min-w-9 text-center text-xs tabular-nums",
              noResults ? "text-destructive" : "text-muted-foreground",
            )}
          >
            {label}
          </span>
        ) : null}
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
