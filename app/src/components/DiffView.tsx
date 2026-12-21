import {
  ChevronDownIcon,
  ChevronRightIcon,
  ChevronsUpDownIcon,
  Columns2Icon,
  FolderIcon,
  FolderOpenIcon,
  ListTreeIcon,
  SearchIcon,
  TextWrapIcon,
  XIcon,
} from "lucide-react";
import {
  Fragment, useId, useLayoutEffect, useMemo, useRef, useState,
  type KeyboardEvent, type ReactNode, type RefObject,
} from "react";
import {
  allDiffItemsFolded,
  buildDiffFileEntries,
  buildDiffFileTree,
  diffHunks,
  filterDiffFiles,
  parsePatch,
  splitDiffRows,
  splitFilePath,
  toggleDiffFolds,
  type DiffFile,
  type DiffFileEntry,
  type DiffFileStatus,
  type DiffFileTreeNode,
  type DiffLine,
} from "../lib/conversation-changes";
import { t } from "../lib/i18n";
import { interfaceLanguage } from "../lib/preferences";
import "./conversation-changes.css";

type DiffSide = "old" | "new";

export type DiffFeedback = {
  path: string;
  side: DiffSide;
  startLine: number;
  endLine: number;
  snippet: string;
  comment: string;
};

export function appendDiffFeedback(draft: string, feedback: DiffFeedback): string {
  const { path, side, startLine, endLine, snippet, comment } = feedback;
  const range = startLine === endLine ? startLine : `${startLine}-${endLine}`;
  const location = `${JSON.stringify(path)}:${range} (${side === "old" ? "before" : "after"})`;
  let fenceLength = 3;
  for (const [match] of snippet.matchAll(/`+/g)) fenceLength = Math.max(fenceLength, match.length + 1);
  const fence = "`".repeat(fenceLength);
  const text = `Review feedback for ${location}\n\n${fence}diff\n${snippet}\n${fence}\n\n${comment}`;
  return draft ? `${draft}\n\n${text}` : text;
}

type FeedbackDraft = {
  patch: string;
  file: string;
  anchor: number;
  end: number;
  side: DiffSide;
  comment: string;
};

function lineClass(line: DiffLine) {
  return line.kind ? `diff-line ${line.kind}` : "diff-line";
}

function fileTitle(file: DiffFile): string {
  if (file.oldPath && file.newPath && file.oldPath !== file.newPath) {
    return `${file.oldPath} → ${file.newPath}`;
  }
  return file.newPath ?? file.oldPath ?? file.header;
}

function statusLabel(status: DiffFileStatus): string {
  switch (status) {
    case "added":
      return t("新增");
    case "deleted":
      return t("删除");
    case "renamed":
      return t("重命名");
    case "copied":
      return reviewLabel("复制", "Copied");
    case "modified":
      return t("修改");
  }
}

function localizeNotice(notice: string): string {
  if (notice === "Empty file added") return t("新增空文件");
  if (notice === "Empty file deleted") return t("删除空文件");
  if (notice === "Binary file differs" || notice.startsWith("Binary files ")) {
    return t("二进制文件有变更");
  }
  if (notice === "Renamed without textual changes" || notice.startsWith("Renamed (")) {
    return t("文件重命名，内容无变更");
  }
  if (notice === "Copied without textual changes") return t("文件复制，内容无变更");
  if (notice === "No textual changes") return t("无文本内容变更");
  if (notice.startsWith("Mode ")) return t("文件权限变更：{0}", notice.slice("Mode ".length));
  return notice;
}

function lineLocation(path: string, side: DiffSide, start: number, end: number) {
  const range = start === end ? start : `${start}–${end}`;
  return `${path}:${range} · ${side === "old" ? reviewLabel("变更前", "Before") : reviewLabel("变更后", "After")}`;
}

function reviewLabel(chinese: string, english: string) {
  return interfaceLanguage() === "en" ? english : chinese;
}

function renderFilePath(file: DiffFile) {
  if (file.oldPath && file.newPath && file.oldPath !== file.newPath) {
    const { dir, name } = splitFilePath(file.newPath);
    return (
      <span className="diff-file-path">
        <span className="diff-file-path-dir" data-tooltip-text="">{file.oldPath} → {dir}</span>
        <span className="diff-file-path-name" data-tooltip-text="">{name}</span>
      </span>
    );
  }
  const title = fileTitle(file);
  const { dir, name } = splitFilePath(title);
  return (
    <span className="diff-file-path">
      {dir ? <span className="diff-file-path-dir" data-tooltip-text="">{dir}</span> : null}
      <span className="diff-file-path-name" data-tooltip-text="">{name}</span>
    </span>
  );
}

function renderLineSign(line: DiffLine): string {
  if (line.kind === "add") return "+";
  if (line.kind === "del") return "-";
  if (line.kind === "hunk" || line.kind === "file") return "";
  return " ";
}

function renderLineCode(line: DiffLine): string {
  if (line.kind === "hunk" || line.kind === "file") return line.text || " ";
  if (line.kind === "add" || line.kind === "del" || line.text.startsWith(" ")) {
    return line.text.slice(1) || " ";
  }
  return line.text || " ";
}

function DiffStats({ additions, deletions, binary }: { additions: number; deletions: number; binary?: boolean }) {
  return (
    <span className="diff-file-stats">
      {additions > 0 ? <span className="diff-stat-add">+{additions}</span> : null}
      {deletions > 0 ? <span className="diff-stat-del">-{deletions}</span> : null}
      {binary ? <span className="diff-stat-meta">{t("二进制")}</span> : null}
    </span>
  );
}

function StatusBadge({ status }: { status: DiffFileStatus }) {
  return <span className={`diff-file-status is-${status}`}>{statusLabel(status)}</span>;
}

type TreeRow = { node: DiffFileTreeNode; level: number; position: number; size: number; parent?: number };

function visibleTreeRows(nodes: readonly DiffFileTreeNode[], folded: ReadonlySet<string>): TreeRow[] {
  const rows: TreeRow[] = [];
  function visit(children: readonly DiffFileTreeNode[], level: number, parent?: number) {
    for (const [index, node] of children.entries()) {
      const row = rows.length;
      rows.push({ node, level, position: index + 1, size: children.length, parent });
      if (node.kind === "directory" && !folded.has(node.key)) visit(node.children, level + 1, row);
    }
  }
  visit(nodes, 1);
  return rows;
}

function DiffFileNavigator({
  id, entries, activeFile, folded, query, onQuery, onToggle, onToggleAll, onReveal, onClose, searchRef,
}: {
  id: string;
  entries: readonly DiffFileEntry[];
  activeFile?: string;
  folded: ReadonlySet<string>;
  query: string;
  onQuery: (query: string) => void;
  onToggle: (key: string) => void;
  onToggleAll: (keys: readonly string[]) => void;
  onReveal: (entry: DiffFileEntry) => void;
  onClose: () => void;
  searchRef: RefObject<HTMLInputElement | null>;
}) {
  const treeRef = useRef<HTMLDivElement>(null);
  const [focusKey, setFocusKey] = useState<string>();
  const { nodes, directoryKeys } = useMemo(() => buildDiffFileTree(entries), [entries]);
  const searching = query.trim().length > 0;
  const rows = useMemo(() => {
    const shown = searching ? filterDiffFiles(entries, query).map((entry) => ({
      kind: "file" as const, key: entry.key, name: entry.path, entry,
    })) : nodes;
    return visibleTreeRows(shown, folded);
  }, [entries, folded, nodes, query, searching]);
  const tabStop = rows.find(({ node }) => node.key === focusKey)
    ?? rows.find(({ node }) => node.key === activeFile)
    ?? rows[0];
  const allFoldersFolded = allDiffItemsFolded(directoryKeys, folded);

  function focusRow(index: number) {
    const tree = treeRef.current;
    const row = tree?.children[index] as HTMLElement | undefined;
    if (!tree || !row) return;
    row.focus({ preventScroll: true });
    const box = row.getBoundingClientRect();
    const viewport = tree.getBoundingClientRect();
    if (box.top < viewport.top) tree.scrollTop += box.top - viewport.top;
    else if (box.bottom > viewport.bottom) tree.scrollTop += box.bottom - viewport.bottom;
  }

  function escape(event: KeyboardEvent) {
    event.preventDefault();
    event.stopPropagation();
    if (query) {
      onQuery("");
      searchRef.current?.focus({ preventScroll: true });
    } else onClose();
  }

  function activate(node: DiffFileTreeNode) {
    if (node.kind === "directory") onToggle(node.key);
    else onReveal(node.entry);
  }

  return (
    <nav id={id} className="diff-file-navigator" aria-label={t("变更文件列表")}>
      <div className="diff-file-search">
        <SearchIcon className="size-3.5" aria-hidden="true" />
        <input
          ref={searchRef}
          type="search"
          aria-label={reviewLabel("搜索变更文件", "Search changed files")}
          placeholder={reviewLabel("搜索变更文件", "Search changed files")}
          value={query}
          onChange={(event) => onQuery(event.target.value)}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing || event.keyCode === 229) return;
            if (event.key === "Escape") escape(event);
            if (event.key === "ArrowDown" && rows.length) {
              event.preventDefault();
              focusRow(0);
            }
            if (event.key === "Enter") {
              const firstFile = rows.find(({ node }) => node.kind === "file");
              if (firstFile) {
                event.preventDefault();
                activate(firstFile.node);
              }
            }
          }}
        />
        {searching ? (
          <span className="diff-file-match-count" role="status">
            {reviewLabel(`${rows.length} / ${entries.length} 个文件`, `${rows.length} of ${entries.length} files`)}
          </span>
        ) : null}
        {query ? (
          <button
            type="button"
            className="diff-summary-btn diff-icon-btn"
            aria-label={t("清除搜索")}
            data-tooltip={t("清除搜索")}
            onClick={() => {
              onQuery("");
              searchRef.current?.focus({ preventScroll: true });
            }}
          >
            <XIcon className="size-3.5" aria-hidden="true" />
          </button>
        ) : null}
        {!searching && directoryKeys.length ? (
          <button
            type="button"
            className="diff-summary-btn diff-fold-folders"
            onClick={() => onToggleAll(directoryKeys)}
          >
            {allFoldersFolded ? reviewLabel("展开文件夹", "Expand folders") : reviewLabel("折叠文件夹", "Collapse folders")}
          </button>
        ) : null}
      </div>
      {rows.length ? (
        <div ref={treeRef} className="diff-file-jump-list" role="tree" aria-label={t("变更文件列表")}>
          {rows.map(({ node, level, position, size, parent }, index) => {
            const isDirectory = node.kind === "directory";
            const expanded = isDirectory && !folded.has(node.key);
            return (
              <div
                key={node.key}
                role="treeitem"
                className="diff-file-jump-item"
                style={{ paddingInlineStart: 8 + 14 * Math.min(level - 1, 8) }}
                data-tooltip={isDirectory ? node.path : fileTitle(node.entry.file)}
                aria-expanded={isDirectory ? expanded : undefined}
                aria-selected={isDirectory ? undefined : node.key === activeFile}
                aria-level={level}
                aria-posinset={position}
                aria-setsize={size}
                tabIndex={tabStop?.node.key === node.key ? 0 : -1}
                onFocus={() => setFocusKey(node.key)}
                onClick={() => activate(node)}
                onKeyDown={(event) => {
                  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
                  switch (event.key) {
                    case "ArrowDown": focusRow(index + 1); break;
                    case "ArrowUp": focusRow(index - 1); break;
                    case "Home": focusRow(0); break;
                    case "End": focusRow(rows.length - 1); break;
                    case "ArrowRight":
                      if (isDirectory) {
                        if (expanded) focusRow(index + 1);
                        else onToggle(node.key);
                      }
                      break;
                    case "ArrowLeft":
                      if (expanded) onToggle(node.key);
                      else if (parent !== undefined) focusRow(parent);
                      break;
                    case "Enter":
                    case " ": activate(node); break;
                    case "Escape": escape(event); return;
                    default: return;
                  }
                  event.preventDefault();
                }}
              >
                {isDirectory ? (
                  <>
                    {expanded ? <FolderOpenIcon className="diff-file-chevron" aria-hidden="true" />
                      : <FolderIcon className="diff-file-chevron" aria-hidden="true" />}
                    <span className="diff-file-path">{node.name}</span>
                    <span className="diff-stat-meta">{t("{0} 个文件", node.fileCount)}</span>
                    <DiffStats {...node} />
                  </>
                ) : (
                  <>
                    <StatusBadge status={node.entry.file.status} />
                    {searching ? renderFilePath(node.entry.file)
                      : <span className="diff-file-path diff-file-path-name">{node.name}</span>}
                    <DiffStats {...node.entry.file} />
                  </>
                )}
              </div>
            );
          })}
        </div>
      ) : (
        <p className="diff-file-search-empty">{reviewLabel("没有匹配的文件", "No matching files")}</p>
      )}
    </nav>
  );
}

function DiffFileLines({ file, lines, hunks, id, split, selection, onSelect, feedback }: {
  file?: DiffFile;
  lines: readonly DiffLine[];
  hunks: ReturnType<typeof diffHunks>;
  id: string;
  split?: boolean;
  selection?: FeedbackDraft;
  onSelect?: (index: number, side: DiffSide, extend: boolean, anchor?: number) => void;
  feedback?: ReactNode;
}) {
  const first = selection ? Math.min(selection.anchor, selection.end) : -1;
  const last = selection ? Math.max(selection.anchor, selection.end) : -1;
  const splitRows = useMemo(() => split ? splitDiffRows(lines) : [], [lines, split]);
  const selected = (index: number) => first <= index && index <= last;

  function gutter(line: DiffLine, index: number, side: DiffSide) {
    const number = line[side];
    const path = side === "old" ? file?.oldPath : file?.newPath;
    if (!onSelect || !path || number === undefined) {
      return <span className="diff-review-gutter" aria-hidden="true">{number}</span>;
    }
    return (
      <button
        type="button"
        className="diff-review-line-number"
        data-side={side}
        aria-label={lineLocation(path, side, number, number)}
        aria-pressed={selected(index) && selection?.side === side}
        onClick={(event) => onSelect(index, side, event.shiftKey)}
        onKeyDown={(event) => {
          if (!event.shiftKey || (event.key !== "ArrowUp" && event.key !== "ArrowDown")) return;
          const direction = event.key === "ArrowUp" ? -1 : 1;
          const range = selection?.side === side && lines[selection.anchor].hunk === line.hunk
            ? selection : undefined;
          let end = range?.end ?? index;
          do {
            end += direction;
          } while (lines[end]?.hunk === line.hunk && lines[end]?.[side] === undefined);
          if (lines[end]?.hunk !== line.hunk) return;
          event.preventDefault();
          onSelect(end, side, true, index);
        }}
      >
        {number}
      </button>
    );
  }

  function code(line: DiffLine) {
    return (
      <>
        <span className="diff-line-sign" aria-hidden="true">{renderLineSign(line)}</span>
        <code>{renderLineCode(line)}</code>
      </>
    );
  }

  function unified(index: number) {
    const line = lines[index];
    const hunk = hunks.get(index);
    return hunk ? (
      <div id={`${id}-hunk-${index}`} className="diff-line hunk diff-hunk">
        <code>{line.text}</code>
        <DiffStats {...hunk} />
      </div>
    ) : (
      <div className={`${lineClass(line)} diff-review-line${selected(index) ? " is-selected" : ""}`}>
        {gutter(line, index, "old")}
        {gutter(line, index, "new")}
        {code(line)}
      </div>
    );
  }

  function half(index: number | undefined, side: DiffSide) {
    if (index === undefined) return <span className="diff-split-empty" aria-hidden="true" />;
    const line = lines[index];
    return (
      <div className={`${lineClass(line)} diff-review-line diff-split-side${selection?.side === side && selected(index) ? " is-selected" : ""}`}>
        {gutter(line, index, side)}
        {code(line)}
      </div>
    );
  }

  return (
    <div className="diff-file-body" data-split={split ? "" : undefined}>
      <div className="diff-body">
        {split ? splitRows.map((row) => "full" in row ? (
          <Fragment key={`full:${row.full}`}>{unified(row.full)}</Fragment>
        ) : (
          <Fragment key={`split:${row.old}:${row.new}`}>
            <div className="diff-split-row">
              {half(row.old, "old")}
              {half(row.new, "new")}
            </div>
            {selection && row[selection.side] === last ? feedback : null}
          </Fragment>
        )) : lines.map((_, index) => (
          <Fragment key={index}>
            {unified(index)}
            {index === last ? feedback : null}
          </Fragment>
        ))}
      </div>
    </div>
  );
}

type DiffViewSettings = {
  foldedFiles: ReadonlySet<string>;
  foldedFolders: ReadonlySet<string>;
  showFileList: boolean;
  activeFile?: string;
  split: boolean;
  wrap: boolean;
};

type DiffScrollPosition = { top: number; file?: string; offset?: number };
type RememberedDiffView = { settings?: DiffViewSettings; scroll?: DiffScrollPosition };

// Scoped folds and scroll restoration follow T3 Code's diffPanelStore.ts and
// components/diffs/useCodeViewScrollRestore.ts (pin and MIT notice in conversation-changes.ts).
const rememberedViews = new Map<string, RememberedDiffView>();
const defaultSettings: DiffViewSettings = {
  foldedFiles: new Set(), foldedFolders: new Set(), showFileList: false, split: false, wrap: false,
};

function rememberView(scope: string, change: RememberedDiffView) {
  const previous = rememberedViews.get(scope);
  rememberedViews.delete(scope);
  rememberedViews.set(scope, { ...previous, ...change });
  if (rememberedViews.size > 64) rememberedViews.delete(rememberedViews.keys().next().value!);
}

function toggleFold(folded: ReadonlySet<string>, key: string) {
  const next = new Set(folded);
  if (!next.delete(key)) next.add(key);
  return next;
}

export function DiffView({ diff, scope, onFeedback }: {
  diff?: string;
  scope: string;
  onFeedback?: (feedback: DiffFeedback) => void;
}) {
  const id = useId();
  const navigatorId = `${id}-files`;
  // The first draft owns the editor. Keep unfinished drafts on the same patch until resolved.
  const [drafts, setDrafts] = useState<FeedbackDraft[]>([]);
  const [settings, setSettings] = useState(() => rememberedViews.get(scope)?.settings ?? defaultSettings);
  const [query, setQuery] = useState("");
  const viewRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const fileListButton = useRef<HTMLButtonElement>(null);
  const focusSearch = useRef(false);
  const restorePending = useRef(false);
  const reveal = useRef<string | undefined>(undefined);

  // A new patch can arrive while the draft still refers to the original lines.
  const activeSelection = onFeedback ? drafts[0] : undefined;
  const patch = activeSelection?.patch ?? diff ?? "";
  const showPatch = Boolean(diff?.trim());
  const { files, preamble, totalAdditions, totalDeletions } = useMemo(() => parsePatch(patch), [patch]);
  const entries = useMemo(() => buildDiffFileEntries(files).map((entry) => ({
    ...entry, hunks: diffHunks(entry.file.lines),
  })), [files]);
  const fileKeys = useMemo(() => entries.map(({ key }) => key), [entries]);

  useLayoutEffect(() => rememberView(scope, { settings }), [scope, settings]);

  function rememberScroll(view: HTMLDivElement) {
    if (restorePending.current || !view.clientHeight) return;
    const top = view.scrollTop;
    const firstSection = view.childElementCount - entries.length;
    let start = 0;
    let end = top > 0 ? entries.length : 0;
    // Find the file at the viewport's top without measuring the diff's rows on every scroll.
    while (start < end) {
      const middle = Math.floor((start + end) / 2);
      const section = view.children[firstSection + middle] as HTMLElement;
      if (section.offsetTop <= top) start = middle + 1;
      else end = middle;
    }
    const entry = entries[start - 1];
    const anchor = view.children[firstSection + start - 1] as HTMLElement | undefined;
    rememberView(scope, { scroll: entry && anchor
      ? { top, file: entry.key, offset: top - anchor.offsetTop }
      : { top },
    });
  }

  useLayoutEffect(() => {
    const view = viewRef.current;
    const position = rememberedViews.get(scope)?.scroll;
    if (!view || !position) return;
    restorePending.current = true;
    const restore = () => {
      // A background Changes tab can receive a refreshed patch while its viewport is hidden.
      if (!view.clientHeight) return false;
      const entry = entries.find(({ key }) => key === position.file);
      const anchor = entry && document.getElementById(`${id}-file-${entry.index}`);
      view.scrollTop = anchor
        ? anchor.offsetTop + Math.min(position.offset ?? 0, Math.max(0, anchor.offsetHeight - 1))
        : position.top;
      restorePending.current = false;
      return true;
    };
    if (restore()) return;
    const observer = new ResizeObserver(() => { if (restore()) observer.disconnect(); });
    observer.observe(view);
    return () => {
      restorePending.current = false;
      observer.disconnect();
    };
  }, [scope, entries, id, showPatch]);

  useLayoutEffect(() => {
    if (focusSearch.current && searchRef.current) {
      focusSearch.current = false;
      searchRef.current.focus({ preventScroll: true });
    }
    const view = viewRef.current;
    if (!view || reveal.current === undefined) return;
    const entry = entries.find(({ key }) => key === reveal.current);
    reveal.current = undefined;
    const file = entry && document.getElementById(`${id}-file-${entry.index}`);
    if (file) {
      view.scrollTop = file.offsetTop;
      rememberScroll(view);
    }
  });

  function openFiles() {
    if (searchRef.current) {
      searchRef.current.focus({ preventScroll: true });
      searchRef.current.select();
      return;
    }
    focusSearch.current = true;
    setSettings((prev) => ({ ...prev, showFileList: true }));
  }

  function closeFiles() {
    setQuery("");
    setSettings((prev) => ({ ...prev, showFileList: false }));
    fileListButton.current?.focus({ preventScroll: true });
  }

  function revealFile(entry: DiffFileEntry) {
    reveal.current = entry.key;
    setSettings((prev) => {
      const foldedFiles = new Set(prev.foldedFiles);
      foldedFiles.delete(entry.key);
      return { ...prev, activeFile: entry.key, foldedFiles };
    });
  }

  function jumpToHunk(fileId: string, index: string) {
    const view = viewRef.current;
    const hunk = document.getElementById(`${fileId}-hunk-${index}`);
    const heading = document.getElementById(`${fileId}-heading`);
    if (!view || !hunk || !heading) return;
    const top = hunk.getBoundingClientRect().top - view.getBoundingClientRect().top - view.clientTop;
    view.scrollTop += top - heading.offsetHeight;
    rememberScroll(view);
  }

  function cancel() {
    setDrafts(drafts.slice(1));
  }

  function select(entry: DiffFileEntry, index: number, side: DiffSide, extend: boolean, anchor = index) {
    if (
      extend && activeSelection?.file === entry.key && activeSelection.side === side &&
      entry.file.lines[activeSelection.anchor].hunk === entry.file.lines[index].hunk
    ) {
      setDrafts([{ ...activeSelection, end: index }, ...drafts.slice(1)]);
      return;
    }
    // Shift changes the end of a range. Returning to its anchor restores the whole range.
    const pending = drafts.filter((draft) => draft.comment.trim());
    const saved = pending.find((draft) =>
      draft.file === entry.key && draft.side === side && draft.anchor === anchor);
    const next = saved ?? { patch, file: entry.key, anchor, end: index, side, comment: "" };
    setDrafts([next, ...pending.filter((draft) => draft !== saved)]);
  }

  if (!showPatch) return null;

  return (
    <div
      className="diff-shell"
      data-wrap={settings.wrap ? "" : undefined}
      onKeyDown={(event) => {
        if (
          entries.length && event.key === "/" && !event.metaKey && !event.ctrlKey && !event.altKey &&
          !event.nativeEvent.isComposing && event.keyCode !== 229 &&
          event.target instanceof Element && !event.target.closest("input, textarea, select, [contenteditable]")
        ) {
          event.preventDefault();
          openFiles();
        }
      }}
    >
      {entries.length ? (
        <div className="diff-summary-bar">
          <div className="diff-summary-stats">
            <span className="diff-summary-count">{t("{0} 个文件", entries.length)}</span>
            <DiffStats additions={totalAdditions} deletions={totalDeletions} />
          </div>
          <div className="diff-summary-actions">
            {onFeedback ? (
              <span className="diff-summary-hint">{t("点击行号评论 · Shift 扩选")}</span>
            ) : null}
            <button
              type="button"
              className="diff-summary-btn"
              ref={fileListButton}
              data-tooltip={reviewLabel("搜索变更文件（/）", "Search changed files (/)")}
              aria-label={reviewLabel("搜索变更文件（/）", "Search changed files (/)")}
              aria-keyshortcuts="/"
              aria-expanded={settings.showFileList}
              aria-controls={settings.showFileList ? navigatorId : undefined}
              onClick={settings.showFileList ? closeFiles : openFiles}
            >
              <ListTreeIcon className="size-3.5" aria-hidden="true" />
              <span>{t("文件列表")}</span>
            </button>
            {entries.length > 1 ? (
              <button
                type="button"
                className="diff-summary-btn"
                onClick={() => setSettings((prev) => ({
                  ...prev, foldedFiles: toggleDiffFolds(fileKeys, prev.foldedFiles),
                }))}
              >
                <ChevronsUpDownIcon className="size-3.5" aria-hidden="true" />
                <span>{allDiffItemsFolded(fileKeys, settings.foldedFiles) ? t("全部展开") : t("全部折叠")}</span>
              </button>
            ) : null}
            <button
              type="button"
              className="diff-summary-btn diff-icon-btn"
              aria-pressed={settings.split}
              aria-label={reviewLabel("并排差异视图", "Side-by-side diff")}
              data-tooltip={reviewLabel("并排差异视图", "Side-by-side diff")}
              onClick={() => setSettings((prev) => ({ ...prev, split: !prev.split }))}
            >
              <Columns2Icon className="size-3.5" aria-hidden="true" />
            </button>
            <button
              type="button"
              className="diff-summary-btn diff-icon-btn"
              aria-pressed={settings.wrap}
              aria-label={reviewLabel("代码行自动换行", "Wrap diff lines")}
              data-tooltip={reviewLabel("代码行自动换行", "Wrap diff lines")}
              onClick={() => setSettings((prev) => ({ ...prev, wrap: !prev.wrap }))}
            >
              <TextWrapIcon className="size-3.5" aria-hidden="true" />
            </button>
          </div>
        </div>
      ) : null}

      {settings.showFileList && entries.length ? (
        <DiffFileNavigator
          id={navigatorId}
          entries={entries}
          activeFile={settings.activeFile}
          folded={settings.foldedFolders}
          query={query}
          onQuery={setQuery}
          onToggle={(key) => setSettings((prev) => ({ ...prev, foldedFolders: toggleFold(prev.foldedFolders, key) }))}
          onToggleAll={(keys) => setSettings((prev) => ({ ...prev, foldedFolders: toggleDiffFolds(keys, prev.foldedFolders) }))}
          onReveal={revealFile}
          onClose={closeFiles}
          searchRef={searchRef}
        />
      ) : null}

      <div
        ref={viewRef}
        className="diff-view"
        role="region"
        aria-label={reviewLabel("代码变更", "Code changes")}
        tabIndex={0}
        onScroll={(event) => rememberScroll(event.currentTarget)}
      >
        {preamble.length ? <DiffFileLines id={`${id}-preamble`} lines={preamble} hunks={diffHunks(preamble)} /> : null}
        {entries.map((entry) => {
          const { key, file, index, hunks } = entry;
          const fileId = `${id}-file-${index}`;
          const isOpen = !settings.foldedFiles.has(key);
          const range = activeSelection?.file === key ? activeSelection : undefined;
          let feedback: ReactNode;
          if (range && onFeedback) {
            const { side, comment } = range;
            const path = (side === "old" ? file.oldPath : file.newPath)!;
            const first = Math.min(range.anchor, range.end);
            const last = Math.max(range.anchor, range.end);
            const startLine = file.lines[first][side]!;
            const endLine = file.lines[last][side]!;
            const location = lineLocation(path, side, startLine, endLine);
            feedback = (
              <form
                key={`${side}:${range.anchor}`}
                className="diff-review-feedback"
                onSubmit={(event) => {
                  event.preventDefault();
                  if (!comment.trim()) return;
                  const snippet = file.lines.slice(first, last + 1).map((row) => row.text).join("\n");
                  onFeedback({ path, side, startLine, endLine, snippet, comment: comment.trim() });
                  cancel();
                }}
                onKeyDown={(event) => {
                  if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                  if (event.key === "Escape") {
                    event.preventDefault();
                    event.stopPropagation();
                    cancel();
                  }
                  if (event.key === "Enter" && (event.metaKey || event.ctrlKey) && comment.trim()) {
                    event.preventDefault();
                    event.currentTarget.requestSubmit();
                  }
                }}
              >
                <label>
                  <code data-tooltip={location} data-tooltip-overflow="">{location}</code>
                  <textarea
                    rows={2}
                    value={comment}
                    onChange={(event) => setDrafts([{ ...range, comment: event.target.value }, ...drafts.slice(1)])}
                    placeholder={reviewLabel("对此处的反馈…", "Feedback on these lines…")}
                    aria-label={reviewLabel("行反馈", "Line feedback")}
                  />
                </label>
                <div className="diff-review-feedback-actions">
                  <button type="button" className="ghost-button" onClick={cancel}>{t("取消")}</button>
                  <button type="submit" className="primary-button" disabled={!comment.trim()}>
                    {reviewLabel("添加到消息", "Add to message")}
                  </button>
                </div>
              </form>
            );
          }

          return (
            <section
              id={fileId}
              className="diff-file"
              key={key}
              data-open={isOpen ? "" : undefined}
              data-current={settings.activeFile === key ? "" : undefined}
              data-diff-file-index={index}
            >
              <div className="diff-file-heading" id={`${fileId}-heading`}>
                <button
                  type="button"
                  className="diff-file-header"
                  data-tooltip={fileTitle(file)} data-tooltip-overflow=""
                  aria-expanded={isOpen}
                  aria-controls={isOpen ? `${fileId}-body` : undefined}
                  onClick={() => setSettings((prev) => ({ ...prev, foldedFiles: toggleFold(prev.foldedFiles, key) }))}
                >
                  {isOpen ? <ChevronDownIcon className="diff-file-chevron" aria-hidden="true" />
                    : <ChevronRightIcon className="diff-file-chevron" aria-hidden="true" />}
                  <StatusBadge status={file.status} />
                  {renderFilePath(file)}
                  <DiffStats {...file} />
                </button>
                {isOpen && hunks.size ? (
                  <select
                    className="diff-hunk-picker"
                    value=""
                    aria-label={reviewLabel(`定位 ${entry.path} 的代码块`, `Jump to hunk in ${entry.path}`)}
                    onChange={(event) => jumpToHunk(fileId, event.target.value)}
                  >
                    <option value="" disabled>
                      {reviewLabel(`${hunks.size} 个代码块`, hunks.size === 1 ? "1 hunk" : `${hunks.size} hunks`)}
                    </option>
                    {[...hunks.keys()].map((row, number) => (
                      <option key={row} value={row}>
                        {number + 1} · {file.lines[row].text}
                      </option>
                    ))}
                  </select>
                ) : null}
              </div>

              {isOpen ? (
                <div id={`${fileId}-body`}>
                  {file.notices.length ? (
                    <div className="diff-file-notices">
                      {file.notices.map((notice) => <span key={notice}>{localizeNotice(notice)}</span>)}
                    </div>
                  ) : null}
                  {file.lines.length ? (
                    <DiffFileLines
                      id={fileId}
                      file={file}
                      lines={file.lines}
                      hunks={hunks}
                      split={settings.split}
                      selection={range}
                      onSelect={onFeedback ? (row, side, extend, anchor) => select(entry, row, side, extend, anchor) : undefined}
                      feedback={feedback}
                    />
                  ) : null}
                </div>
              ) : null}
            </section>
          );
        })}
      </div>
    </div>
  );
}
