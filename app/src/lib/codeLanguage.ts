export type CodeLanguageInfo = {
  grammar: string;
  label: string;
};

export type HastNode = {
  type?: string;
  value?: string;
  properties?: { className?: unknown };
  children?: HastNode[];
};

export type HighlightSpan = {
  text: string;
  classes?: string[];
};

const filenameLanguages = new Map<string, CodeLanguageInfo>([
  ["dockerfile", { grammar: "dockerfile", label: "Dockerfile" }],
  ["makefile", { grammar: "makefile", label: "Makefile" }],
  ["gnumakefile", { grammar: "makefile", label: "Makefile" }],
  ["cmakelists.txt", { grammar: "cmake", label: "CMake" }],
  ["cargo.toml", { grammar: "ini", label: "TOML" }],
  ["pyproject.toml", { grammar: "ini", label: "TOML" }],
  ["go.mod", { grammar: "go", label: "Go" }],
]);

const extensionLanguages = new Map<string, CodeLanguageInfo>([
  ["py", { grammar: "python", label: "Python" }],
  ["pyw", { grammar: "python", label: "Python" }],
  ["pyi", { grammar: "python", label: "Python" }],
  ["ts", { grammar: "typescript", label: "TypeScript" }],
  ["mts", { grammar: "typescript", label: "TypeScript" }],
  ["cts", { grammar: "typescript", label: "TypeScript" }],
  ["tsx", { grammar: "typescript", label: "TSX" }],
  ["js", { grammar: "javascript", label: "JavaScript" }],
  ["mjs", { grammar: "javascript", label: "JavaScript" }],
  ["cjs", { grammar: "javascript", label: "JavaScript" }],
  ["jsx", { grammar: "javascript", label: "JSX" }],
  ["rs", { grammar: "rust", label: "Rust" }],
  ["go", { grammar: "go", label: "Go" }],
  ["java", { grammar: "java", label: "Java" }],
  ["kt", { grammar: "kotlin", label: "Kotlin" }],
  ["kts", { grammar: "kotlin", label: "Kotlin" }],
  ["swift", { grammar: "swift", label: "Swift" }],
  ["c", { grammar: "c", label: "C" }],
  ["h", { grammar: "c", label: "C" }],
  ["cpp", { grammar: "cpp", label: "C++" }],
  ["cc", { grammar: "cpp", label: "C++" }],
  ["cxx", { grammar: "cpp", label: "C++" }],
  ["hpp", { grammar: "cpp", label: "C++" }],
  ["cs", { grammar: "csharp", label: "C#" }],
  ["rb", { grammar: "ruby", label: "Ruby" }],
  ["php", { grammar: "php", label: "PHP" }],
  ["sh", { grammar: "bash", label: "Shell" }],
  ["bash", { grammar: "bash", label: "Bash" }],
  ["zsh", { grammar: "bash", label: "Zsh" }],
  ["fish", { grammar: "bash", label: "Shell" }],
  ["sql", { grammar: "sql", label: "SQL" }],
  ["json", { grammar: "json", label: "JSON" }],
  ["jsonc", { grammar: "json", label: "JSONC" }],
  ["jsonl", { grammar: "json", label: "JSONL" }],
  ["yaml", { grammar: "yaml", label: "YAML" }],
  ["yml", { grammar: "yaml", label: "YAML" }],
  ["toml", { grammar: "ini", label: "TOML" }],
  ["ini", { grammar: "ini", label: "INI" }],
  ["conf", { grammar: "ini", label: "Config" }],
  ["cfg", { grammar: "ini", label: "Config" }],
  ["env", { grammar: "bash", label: "Env" }],
  ["xml", { grammar: "xml", label: "XML" }],
  ["html", { grammar: "xml", label: "HTML" }],
  ["htm", { grammar: "xml", label: "HTML" }],
  ["svg", { grammar: "xml", label: "SVG" }],
  ["css", { grammar: "css", label: "CSS" }],
  ["scss", { grammar: "scss", label: "SCSS" }],
  ["less", { grammar: "less", label: "Less" }],
  ["md", { grammar: "markdown", label: "Markdown" }],
  ["mdx", { grammar: "markdown", label: "MDX" }],
  ["diff", { grammar: "diff", label: "Diff" }],
  ["patch", { grammar: "diff", label: "Diff" }],
  ["lua", { grammar: "lua", label: "Lua" }],
  ["r", { grammar: "r", label: "R" }],
  ["graphql", { grammar: "graphql", label: "GraphQL" }],
  ["gql", { grammar: "graphql", label: "GraphQL" }],
  ["dockerfile", { grammar: "dockerfile", label: "Dockerfile" }],
]);

export function detectCodeLanguage(filePath: string): CodeLanguageInfo | undefined {
  const normalized = filePath.trim().replace(/\\/g, "/");
  const base = normalized.slice(normalized.lastIndexOf("/") + 1).toLowerCase();
  if (!base) return undefined;
  const byName = filenameLanguages.get(base);
  if (byName) return byName;
  const dot = base.lastIndexOf(".");
  if (dot < 0 || dot === base.length - 1) return undefined;
  return extensionLanguages.get(base.slice(dot + 1));
}

export function splitHastIntoLines(children: readonly HastNode[]): HighlightSpan[][] {
  const lines: HighlightSpan[][] = [[]];

  function appendText(text: string, classes?: string[]) {
    if (!text) return;
    const parts = text.split("\n");
    for (let index = 0; index < parts.length; index += 1) {
      if (index > 0) lines.push([]);
      const segment = parts[index];
      if (!segment) continue;
      const line = lines[lines.length - 1];
      const previous = line[line.length - 1];
      if (
        previous &&
        previous.classes?.join(" ") === classes?.join(" ")
      ) {
        previous.text += segment;
      } else {
        line.push(classes?.length ? { text: segment, classes } : { text: segment });
      }
    }
  }

  function visit(node: HastNode, inherited?: string[]) {
    if (node.type === "text" && typeof node.value === "string") {
      appendText(node.value, inherited);
      return;
    }
    if (node.type !== "element") return;
    const own = Array.isArray(node.properties?.className)
      ? node.properties.className.filter((item): item is string => typeof item === "string")
      : [];
    const nextClasses = own.length
      ? (inherited?.length ? [...inherited, ...own] : own)
      : inherited;
    for (const child of node.children ?? []) {
      visit(child, nextClasses);
    }
  }

  for (const child of children) {
    visit(child);
  }
  return lines;
}
