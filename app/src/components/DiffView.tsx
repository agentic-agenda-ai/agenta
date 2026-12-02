import { useMemo, useState } from "react";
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

type DiffLine = {
  text: string;
  kind?: "file" | "hunk" | "add" | "del";
  hunk?: number;
  old?: number;
  new?: number;
};

type DiffFile = {
  header: string;
  oldPath?: string;
  newPath?: string;
  lines: DiffLine[];
};

function gitPath(path: string): string {
  if (!path.startsWith('"') || !path.endsWith('"')) return path;
  const escapes: Record<string, string> = {
    a: "\x07", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\v", '"': '"', "\\": "\\",
  };
  return path.slice(1, -1).replace(/(?:\\[0-7]{3})+|\\[abfnrtv"\\]/g, (value) => {
    const octal = Array.from(value.matchAll(/\\([0-7]{3})/g), ([, digits]) => parseInt(digits, 8));
    return octal.length ? new TextDecoder().decode(Uint8Array.from(octal)) : escapes[value[1]];
  });
}

function patchPath(marked: string, prefix: string): string | undefined {
  const path = gitPath(marked.split("\t", 1)[0]);
  return path === "/dev/null" ? undefined : path.startsWith(prefix) ? path.slice(prefix.length) : path;
}

function parsePatch(diff: string) {
  const files: DiffFile[] = [];
  const preamble: DiffLine[] = [];
  let file: DiffFile | undefined;
  let hunk: { row: number; old: number; new: number; oldLeft: number; newLeft: number } | undefined;
  const lines = diff.split("\n");
  if (lines.at(-1) === "") lines.pop();
  for (const text of lines) {
    if (text.startsWith("diff --git ")) {
      file = {
        header: text.replace(/^diff --git (?:a\/)?/, "").replace(/ b\//, " → "),
        lines: [],
      };
      files.push(file);
      hunk = undefined;
      continue;
    }
    const rows = file?.lines ?? preamble;
    const marker = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(text);
    if (marker) {
      const [, old, oldCount, next, newCount] = marker;
      hunk = { row: rows.length, old: Number(old), new: Number(next),
        oldLeft: Number(oldCount ?? 1), newLeft: Number(newCount ?? 1) };
      rows.push({ text, kind: "hunk" });
    } else if (hunk && (hunk.oldLeft > 0 || hunk.newLeft > 0) && /^[ +\-]|^$/.test(text)) {
      const row: DiffLine = { text, hunk: hunk.row };
      if (!text.startsWith("+") && hunk.oldLeft > 0) {
        row.old = hunk.old++;
        hunk.oldLeft--;
      }
      if (!text.startsWith("-") && hunk.newLeft > 0) {
        row.new = hunk.new++;
        hunk.newLeft--;
      }
      if (text.startsWith("+")) row.kind = "add";
      if (text.startsWith("-")) row.kind = "del";
      rows.push(row);
    } else {
      const metadata = /^(--- |\+\+\+ |rename from |rename to |copy from |copy to )/.exec(text)?.[0];
      if (file && metadata) {
        const path = text.slice(metadata.length);
        if (metadata === "--- ") file.oldPath = patchPath(path, "a/");
        else if (metadata === "+++ ") file.newPath = patchPath(path, "b/");
        else if (metadata.endsWith("from ")) file.oldPath = gitPath(path);
        else file.newPath = gitPath(path);
      }
      rows.push({ text, kind: metadata || text.startsWith("index ") ? "file" : undefined });
    }
  }
  return { files, preamble };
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

function lineLocation(path: string, side: DiffSide, start: number, end: number) {
  const range = start === end ? start : `${start}–${end}`;
  return `${path}:${range} · ${side === "old" ? reviewLabel("变更前", "Before") : reviewLabel("变更后", "After")}`;
}

function reviewLabel(chinese: string, english: string) {
  return interfaceLanguage() === "en" ? english : chinese;
}

export function DiffView({ diff, onFeedback }: {
  diff: string;
  onFeedback?: (feedback: DiffFeedback) => void;
}) {
  const [selection, setSelection] = useState<Selection>();
  const [comment, setComment] = useState("");
  // Keep the patch immutable while the draft refers to its lines.
  const patch = selection?.patch ?? diff;
  const { files, preamble } = useMemo(() => parsePatch(patch), [patch]);

  function cancel() {
    setSelection(undefined);
    setComment("");
  }

  function select(file: DiffFile, fileIndex: number, rowIndex: number, side: DiffSide, extend: boolean) {
    if (!onFeedback) return;
    if (extend && selection?.file === fileIndex && selection.side === side &&
      file.lines[selection.anchor].hunk === file.lines[rowIndex].hunk) {
      setSelection({ ...selection, end: rowIndex });
    } else {
      setSelection({ patch, file: fileIndex, anchor: rowIndex, end: rowIndex, side });
    }
  }

  function plainLines(lines: DiffLine[]) {
    return <pre className="diff-body">{lines.map((line, index) => (
      <span className={lineClass(line)} key={index}>{line.text || " "}</span>
    ))}</pre>;
  }

  return (
    <div className="diff-view">
      {preamble.length > 0 ? plainLines(preamble) : null}
      {files.map((file, fileIndex) => {
        const range = selection?.file === fileIndex ? selection : undefined;
        const first = range ? Math.min(range.anchor, range.end) : -1;
        const last = range ? Math.max(range.anchor, range.end) : -1;
        return (
          <details className="diff-file" key={`${fileTitle(file)}-${fileIndex}`} open>
            <summary>{fileTitle(file)}</summary>
            {onFeedback ? <div className="diff-body">
              {file.lines.map((line, index) => {
                const selected = first <= index && index <= last;
                return (
                  <div key={index}>
                    <div className={`${lineClass(line)} diff-review-line${selected ? " is-selected" : ""}`}>
                      {(["old", "new"] as const).map((side) => {
                        const number = line[side];
                        const path = side === "old" ? file.oldPath : file.newPath;
                        return path && number !== undefined ? (
                          <button type="button" className="diff-review-line-number" key={side}
                            aria-label={lineLocation(path, side, number, number)}
                            aria-pressed={selected && range?.side === side}
                            onClick={(event) => select(file, fileIndex, index, side, event.shiftKey)}
                            onKeyDown={(event) => {
                              if (!event.shiftKey || !["ArrowUp", "ArrowDown"].includes(event.key)) return;
                              const direction = event.key === "ArrowUp" ? -1 : 1;
                              const active = range?.side === side && file.lines[range.anchor].hunk === line.hunk ? range : undefined;
                              let end = active?.end ?? index;
                              do { end += direction; } while (
                                file.lines[end]?.hunk === line.hunk && file.lines[end]?.[side] === undefined
                              );
                              if (file.lines[end]?.hunk !== line.hunk) return;
                              event.preventDefault();
                              setSelection({ patch, file: fileIndex, anchor: active?.anchor ?? index, end, side });
                            }}>
                            {number}
                          </button>
                        ) : <span className="diff-review-gutter" key={side} aria-hidden="true">{number}</span>;
                      })}
                      <code>{line.text || " "}</code>
                    </div>
                    {range && index === last ? (() => {
                      const { side } = range;
                      const path = (side === "old" ? file.oldPath : file.newPath)!;
                      const startLine = file.lines[first][side]!;
                      const endLine = file.lines[last][side]!;
                      const location = lineLocation(path, side, startLine, endLine);
                      return <form className="diff-review-feedback" onSubmit={(event) => {
                        event.preventDefault();
                        if (!comment.trim()) return;
                        const snippet = file.lines.slice(first, last + 1).map((row) => row.text).join("\n");
                        onFeedback({ path, side, startLine, endLine, snippet, comment: comment.trim() });
                        cancel();
                      }} onKeyDown={(event) => {
                        if (event.key === "Escape") {
                          event.stopPropagation();
                          cancel();
                        }
                      }}>
                        <label>
                          <code title={location}>{location}</code>
                          <textarea rows={2} value={comment} onChange={(event) => setComment(event.target.value)}
                            placeholder={reviewLabel("对此处的反馈…", "Feedback on these lines…")}
                            aria-label={reviewLabel("行反馈", "Line feedback")} />
                        </label>
                        <div className="diff-review-feedback-actions">
                          <button type="button" className="ghost-button" onClick={cancel}>{t("取消")}</button>
                          <button type="submit" className="primary-button" disabled={!comment.trim()}>
                            {reviewLabel("添加到消息", "Add to message")}
                          </button>
                        </div>
                      </form>;
                    })() : null}
                  </div>
                );
              })}
            </div> : plainLines(file.lines)}
          </details>
        );
      })}
    </div>
  );
}
