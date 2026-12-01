function lineClass(line: string): string {
  if (line.startsWith("diff --git ") || line.startsWith("index ") || line.startsWith("--- ") || line.startsWith("+++ ")) {
    return "diff-line file";
  }
  if (line.startsWith("@@")) return "diff-line hunk";
  if (line.startsWith("+")) return "diff-line add";
  if (line.startsWith("-")) return "diff-line del";
  return "diff-line";
}

export function DiffView({ diff }: { diff: string }) {
  const files: { header: string; lines: string[] }[] = [];
  const preamble: string[] = [];
  for (const line of diff.split("\n")) {
    if (line.startsWith("diff --git ")) {
      files.push({ header: line.replace(/^diff --git a\//, "").replace(/ b\//, " → "), lines: [] });
    } else if (files.length > 0) {
      files[files.length - 1].lines.push(line);
    } else {
      preamble.push(line);
    }
  }
  return (
    <div className="diff-view">
      {preamble.length > 0 ? (
        <pre className="diff-body">
          {preamble.map((line, index) => (
            <span className={lineClass(line)} key={index}>
              {line || " "}
            </span>
          ))}
        </pre>
      ) : null}
      {files.map((file, index) => (
        <details className="diff-file" key={index} open>
          <summary>{file.header}</summary>
          <pre className="diff-body">
            {file.lines.map((line, lineIndex) => (
              <span className={lineClass(line)} key={lineIndex}>
                {line || " "}
              </span>
            ))}
          </pre>
        </details>
      ))}
    </div>
  );
}
