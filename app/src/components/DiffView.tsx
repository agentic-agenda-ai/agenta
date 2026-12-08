import {
  ChevronDownIcon,
  ChevronRightIcon,
  ChevronsUpDownIcon,
  ListTreeIcon,
} from "lucide-react";
import { useMemo, useRef, useState } from "react";
import {
  parsePatch,
  splitFilePath,
  type DiffFile,
  type DiffFileStatus,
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

type Selection = {
  patch: string;
  file: number;
  anchor: number;
  end: number;
  side: DiffSide;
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
  if (file.status === "renamed" && file.oldPath && file.newPath && file.oldPath !== file.newPath) {
    const { dir, name } = splitFilePath(file.newPath);
    return (
      <span className="diff-file-path">
        <span className="diff-file-path-dir">{file.oldPath} → {dir}</span>
        <span className="diff-file-path-name">{name}</span>
      </span>
    );
  }
  const title = fileTitle(file);
  const { dir, name } = splitFilePath(title);
  return (
    <span className="diff-file-path">
      {dir ? <span className="diff-file-path-dir">{dir}</span> : null}
      <span className="diff-file-path-name">{name}</span>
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

export function DiffView({
  diff,
  onFeedback,
}: {
  diff: string;
  onFeedback?: (feedback: DiffFeedback) => void;
}) {
  const [selection, setSelection] = useState<Selection>();
  const [comment, setComment] = useState("");
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set());
  const [showFileList, setShowFileList] = useState(false);
  const viewRef = useRef<HTMLDivElement>(null);

  // Keep the patch immutable while the draft refers to its lines.
  const patch = selection?.patch ?? diff;
  const { files, preamble, totalAdditions, totalDeletions } = useMemo(
    () => parsePatch(patch),
    [patch],
  );

  const fileKeys = useMemo(
    () => files.map((file, fileIndex) => `${fileTitle(file)}-${fileIndex}`),
    [files],
  );
  const allCollapsed = files.length > 0 && fileKeys.every((key) => collapsed.has(key));

  function cancel() {
    setSelection(undefined);
    setComment("");
  }

  function select(file: DiffFile, fileIndex: number, rowIndex: number, side: DiffSide, extend: boolean) {
    if (!onFeedback) return;
    if (
      extend &&
      selection?.file === fileIndex &&
      selection.side === side &&
      file.lines[selection.anchor].hunk === file.lines[rowIndex].hunk
    ) {
      setSelection({ ...selection, end: rowIndex });
    } else {
      setSelection({ patch, file: fileIndex, anchor: rowIndex, end: rowIndex, side });
    }
  }

  function toggleFile(fileKey: string) {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(fileKey)) next.delete(fileKey);
      else next.add(fileKey);
      return next;
    });
  }

  function toggleAllFiles() {
    if (allCollapsed) {
      setCollapsed(new Set());
    } else {
      setCollapsed(new Set(fileKeys));
    }
  }

  function jumpToFile(fileIndex: number, fileKey: string) {
    setCollapsed((prev) => {
      if (!prev.has(fileKey)) return prev;
      const next = new Set(prev);
      next.delete(fileKey);
      return next;
    });
    requestAnimationFrame(() => {
      const target = viewRef.current?.querySelector<HTMLElement>(
        `[data-diff-file-index="${fileIndex}"]`,
      );
      target?.scrollIntoView({ block: "start", behavior: "smooth" });
    });
  }

  function plainLines(lines: DiffLine[]) {
    return (
      <div className="diff-file-body">
        <div className="diff-body">
          {lines.map((line, index) => (
            <div className={`${lineClass(line)} diff-review-line`} key={index}>
              <span className="diff-review-gutter" aria-hidden="true">
                {line.old}
              </span>
              <span className="diff-review-gutter" aria-hidden="true">
                {line.new}
              </span>
              <span className="diff-line-sign" aria-hidden="true">
                {renderLineSign(line)}
              </span>
              <code>{renderLineCode(line)}</code>
            </div>
          ))}
        </div>
      </div>
    );
  }

  return (
    <div className="diff-shell">
      {files.length > 0 ? (
        <div className="diff-summary-bar">
          <div className="diff-summary-stats">
            <span className="diff-summary-count">{t("{0} 个文件", files.length)}</span>
            {totalAdditions > 0 ? <span className="diff-stat-add">+{totalAdditions}</span> : null}
            {totalDeletions > 0 ? <span className="diff-stat-del">-{totalDeletions}</span> : null}
          </div>
          <div className="diff-summary-actions">
            {onFeedback ? (
              <span className="diff-summary-hint">{t("点击行号评论 · Shift 扩选")}</span>
            ) : null}
            {files.length > 1 ? (
              <>
                <button
                  type="button"
                  className="diff-summary-btn"
                  aria-expanded={showFileList}
                  onClick={() => setShowFileList((value) => !value)}
                >
                  <ListTreeIcon className="size-3.5" aria-hidden="true" />
                  <span>{t("文件列表")}</span>
                </button>
                <button type="button" className="diff-summary-btn" onClick={toggleAllFiles}>
                  <ChevronsUpDownIcon className="size-3.5" aria-hidden="true" />
                  <span>{allCollapsed ? t("全部展开") : t("全部折叠")}</span>
                </button>
              </>
            ) : null}
          </div>
        </div>
      ) : null}

      {showFileList && files.length > 1 ? (
        <div className="diff-file-jump-list" role="navigation" aria-label={t("变更文件列表")}>
          {files.map((file, fileIndex) => {
            const key = fileKeys[fileIndex];
            const title = fileTitle(file);
            return (
              <button
                key={key}
                type="button"
                className="diff-file-jump-item"
                title={title}
                onClick={() => jumpToFile(fileIndex, key)}
              >
                <span className={`diff-file-status is-${file.status}`}>
                  {statusLabel(file.status)}
                </span>
                {renderFilePath(file)}
                <span className="diff-file-stats">
                  {file.additions > 0 ? <span className="diff-stat-add">+{file.additions}</span> : null}
                  {file.deletions > 0 ? <span className="diff-stat-del">-{file.deletions}</span> : null}
                  {file.binary ? <span className="diff-stat-meta">{t("二进制")}</span> : null}
                </span>
              </button>
            );
          })}
        </div>
      ) : null}

      <div ref={viewRef} className="diff-view">
        {preamble.length > 0 ? plainLines(preamble) : null}
        {files.map((file, fileIndex) => {
          const key = fileKeys[fileIndex];
          const isOpen = !collapsed.has(key);
          const range = selection?.file === fileIndex ? selection : undefined;
          const first = range ? Math.min(range.anchor, range.end) : -1;
          const last = range ? Math.max(range.anchor, range.end) : -1;

          return (
            <section
              className="diff-file"
              key={key}
              data-open={isOpen ? "" : undefined}
              data-diff-file-index={fileIndex}
            >
              <button
                type="button"
                className="diff-file-header"
                aria-expanded={isOpen}
                onClick={() => toggleFile(key)}
              >
                {isOpen ? (
                  <ChevronDownIcon className="diff-file-chevron" aria-hidden="true" />
                ) : (
                  <ChevronRightIcon className="diff-file-chevron" aria-hidden="true" />
                )}
                <span className={`diff-file-status is-${file.status}`}>
                  {statusLabel(file.status)}
                </span>
                {renderFilePath(file)}
                <span className="diff-file-stats">
                  {file.additions > 0 ? <span className="diff-stat-add">+{file.additions}</span> : null}
                  {file.deletions > 0 ? <span className="diff-stat-del">-{file.deletions}</span> : null}
                  {file.binary ? <span className="diff-stat-meta">{t("二进制")}</span> : null}
                </span>
              </button>

              {isOpen ? (
                file.lines.length === 0 ? (
                  <div className="diff-file-empty">
                    {file.notices.map((notice, index) => (
                      <span key={index}>{localizeNotice(notice)}</span>
                    ))}
                  </div>
                ) : onFeedback ? (
                  <div className="diff-file-body">
                    <div className="diff-body">
                      {file.lines.map((line, index) => {
                        const selected = first <= index && index <= last;
                        return (
                          <div key={index}>
                            <div
                              className={`${lineClass(line)} diff-review-line${selected ? " is-selected" : ""}`}
                            >
                              {(["old", "new"] as const).map((side) => {
                                const number = line[side];
                                const path = side === "old" ? file.oldPath : file.newPath;
                                return path && number !== undefined ? (
                                  <button
                                    type="button"
                                    className="diff-review-line-number"
                                    key={side}
                                    aria-label={lineLocation(path, side, number, number)}
                                    aria-pressed={selected && range?.side === side}
                                    onClick={(event) =>
                                      select(file, fileIndex, index, side, event.shiftKey)
                                    }
                                    onKeyDown={(event) => {
                                      if (
                                        !event.shiftKey ||
                                        !["ArrowUp", "ArrowDown"].includes(event.key)
                                      ) {
                                        return;
                                      }
                                      const direction = event.key === "ArrowUp" ? -1 : 1;
                                      const active =
                                        range?.side === side &&
                                        file.lines[range.anchor].hunk === line.hunk
                                          ? range
                                          : undefined;
                                      let end = active?.end ?? index;
                                      do {
                                        end += direction;
                                      } while (
                                        file.lines[end]?.hunk === line.hunk &&
                                        file.lines[end]?.[side] === undefined
                                      );
                                      if (file.lines[end]?.hunk !== line.hunk) return;
                                      event.preventDefault();
                                      setSelection({
                                        patch,
                                        file: fileIndex,
                                        anchor: active?.anchor ?? index,
                                        end,
                                        side,
                                      });
                                    }}
                                  >
                                    {number}
                                  </button>
                                ) : (
                                  <span
                                    className="diff-review-gutter"
                                    key={side}
                                    aria-hidden="true"
                                  >
                                    {number}
                                  </span>
                                );
                              })}
                              <span className="diff-line-sign" aria-hidden="true">
                                {renderLineSign(line)}
                              </span>
                              <code>{renderLineCode(line)}</code>
                            </div>

                            {range && index === last
                              ? (() => {
                                  const { side } = range;
                                  const path = (side === "old" ? file.oldPath : file.newPath)!;
                                  const startLine = file.lines[first][side]!;
                                  const endLine = file.lines[last][side]!;
                                  const location = lineLocation(path, side, startLine, endLine);
                                  return (
                                    <form
                                      className="diff-review-feedback"
                                      onSubmit={(event) => {
                                        event.preventDefault();
                                        if (!comment.trim()) return;
                                        const snippet = file.lines
                                          .slice(first, last + 1)
                                          .map((row) => row.text)
                                          .join("\n");
                                        onFeedback({
                                          path,
                                          side,
                                          startLine,
                                          endLine,
                                          snippet,
                                          comment: comment.trim(),
                                        });
                                        cancel();
                                      }}
                                      onKeyDown={(event) => {
                                        if (event.key === "Escape") {
                                          event.stopPropagation();
                                          cancel();
                                        }
                                      }}
                                    >
                                      <label>
                                        <code title={location}>{location}</code>
                                        <textarea
                                          rows={2}
                                          value={comment}
                                          onChange={(event) => setComment(event.target.value)}
                                          placeholder={reviewLabel(
                                            "对此处的反馈…",
                                            "Feedback on these lines…",
                                          )}
                                          aria-label={reviewLabel("行反馈", "Line feedback")}
                                        />
                                      </label>
                                      <div className="diff-review-feedback-actions">
                                        <button
                                          type="button"
                                          className="ghost-button"
                                          onClick={cancel}
                                        >
                                          {t("取消")}
                                        </button>
                                        <button
                                          type="submit"
                                          className="primary-button"
                                          disabled={!comment.trim()}
                                        >
                                          {reviewLabel("添加到消息", "Add to message")}
                                        </button>
                                      </div>
                                    </form>
                                  );
                                })()
                              : null}
                          </div>
                        );
                      })}
                    </div>
                  </div>
                ) : (
                  plainLines(file.lines)
                )
              ) : null}
            </section>
          );
        })}
      </div>
    </div>
  );
}
