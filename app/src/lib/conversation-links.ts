// File positions and Markdown path recognition adapted from T3 Code (MIT, docs/licenses/t3code.txt).
// Pin 4b2f05abc3b7ba6f5d3e291af7f7707ff2dfe73a, packages/shared/src/{fileLinks,markdownLinks}.ts.

import type { ConversationArtifact } from "../protocol/index.ts";

const controlOrBackslash = /[\u0000-\u001f\u007f\\]/;
const scheme = /^[a-z][a-z\d+.-]*:/i;
const positionSuffix = /:(\d+)(?::(\d+)|-\d+)?$/;
const positionHash = /^#L(\d+)(?:C(\d+)|-L?\d+)?$/i;
const elidedSegment = /(?:^|\/)(?:\.{3,}|…)(?:\/|$)/;
const filename = /\.[\p{L}\p{N}_+-]+$/u;
const commonFilename = /^(?:README|LICENSE|LICENCE|COPYING|NOTICE|CHANGELOG|AUTHORS|CODEOWNERS|Makefile|GNUmakefile|Dockerfile|Containerfile|Justfile|Gemfile|Brewfile|Procfile|Caddyfile|Vagrantfile|Jenkinsfile|Podfile|BUILD|WORKSPACE|\.(?:gitignore|gitattributes|dockerignore|editorconfig|npmrc|env))$/i;
const commonExtension = /\.(?:md|markdown|txt|log|csv|tsv|docx?|xlsx?|pdf|zip|png|jpe?g|gif|webp|svg|jsonc?|html?|css|scss|vue|svelte|[cm]?[jt]sx?|py|rs|go|sh|java|kt|swift|[ch]|cpp|cc|hpp|rb|sql|xml|ya?ml|toml|ini|conf|lock|diff|patch)$/i;
// Bare code filenames are ordinary inline code unless the artifact registry knows them.
const sourceCodeExtension = /\.(?:[cm]?[jt]sx?|py|rs|go|sh|java|kt|swift|[ch]|cpp|cc|hpp|rb|vue|svelte|css|scss|sql)$/i;
const hostname = /^(?:localhost|\d+(?:\.\d+)+|[^/]+\.(?:com|org|net|edu|gov|io|dev|ai|app|co|uk|de|cn|jp))$/i;
const proseRoot = /^\/(?:Users|home|tmp|var|etc|opt|mnt|Volumes|private|root|usr|srv|workspaces?)\//;
const scriptPunctuation = /(?=[　-〿＀-￯،؛؟۔])[\p{P}\p{S}]/u;

export function externalConversationUrl(value: string): string | undefined {
  const target = value.trim();
  if (!/^https?:\/\/[^/\s]/i.test(target) || controlOrBackslash.test(target)) return;
  const url = URL.parse(target);
  if (url && !url.username && !url.password) return url.href;
}

export function inlineCodeConversationUrl(value: string): string | undefined {
  const target = value.trim();
  if (!target || /\s/.test(target)) return;
  return externalConversationUrl(target);
}

function decodeFilePath(value: string): string {
  try {
    return decodeURIComponent(value.replace(/%(?![0-9a-f]{2})/gi, "%25"));
  } catch {
    return value;
  }
}

function positivePosition(value: string | undefined) {
  const number = Number(value);
  return number > 0 && number <= 0xffff_ffff ? number : undefined;
}

export function conversationFileTarget(value: string, encoded = false): string | undefined {
  // The parser preserves spaces inside angle destinations. Only inline code has padding to trim.
  const target = encoded ? value : value.trim();
  if (!target || controlOrBackslash.test(target)) return;
  const fileUri = /^file:\/\/(?:localhost(?=\/))?(?=\/(?!\/))/i.exec(target);
  const sandbox = /^sandbox:(?=\/(?!\/))/i.exec(target);
  const uriPrefix = fileUri ?? sandbox;
  const rawPath = uriPrefix ? target.slice(uriPrefix[0].length) : target;
  const isDestination = encoded || Boolean(uriPrefix);
  const fragment = rawPath.indexOf("#");
  const hash = fragment < 0 ? "" : rawPath.slice(fragment);
  const hashPosition = positionHash.exec(isDestination ? decodeFilePath(hash) : hash);
  const pathWithQuery = fragment >= 0 && (isDestination || hashPosition)
    ? rawPath.slice(0, fragment) : rawPath;
  const query = isDestination ? pathWithQuery.indexOf("?") : -1;
  const authoredPath = query >= 0 ? pathWithQuery.slice(0, query) : pathWithQuery;
  const decoded = isDestination ? decodeFilePath(authoredPath) : authoredPath;
  const suffix = positionSuffix.exec(decoded);
  const path = suffix ? decoded.slice(0, suffix.index) : decoded;
  const checked = path.trimStart();
  if (!checked || controlOrBackslash.test(path) || /^(?:\/\/|[?#]|\/?[a-z]:\/)/i.test(checked) ||
      scheme.test(checked) || elidedSegment.test(path)) return;
  if (uriPrefix && (!path.startsWith("/") || path === "/")) return;

  const position = suffix ?? hashPosition;
  const line = positivePosition(position?.[1]);
  const column = positivePosition(position?.[2]);
  const location = line ? `:${line}${column ? `:${column}` : ""}` : "";
  const basename = path.split("/").at(-1)?.trimEnd() ?? "";
  const fileShapedName = filename.test(basename) || commonFilename.test(basename);
  if (!isDestination) {
    const explicitPath = /^(?:\/|\.{1,2}\/)/.test(path);
    if (/[<>`|*?]/.test(path) || (!explicitPath && hostname.test(path.split("/", 1)[0])) ||
        (/\s/.test(path) && (!explicitPath || !fileShapedName || /(?:^|\/)\.?s?bin\/|\s[-;&]/.test(path)))) return;
    // Keep the static fallback conservative: unknown extensions and bare code
    // filenames stay literal unless the known-artifact matcher recognizes them.
    if (!explicitPath && !commonFilename.test(basename) && !commonExtension.test(basename)) return;
    if (!explicitPath && !path.includes("/") && sourceCodeExtension.test(basename)) return;
    if (!explicitPath && !basename) return;
  } else if (!uriPrefix && !path.includes("/") && !fileShapedName) {
    return;
  }

  if (fileUri) {
    try {
      return `file://${path.split("/").map(encodeURIComponent).join("/")}${location}`;
    } catch {
      return;
    }
  }
  return `${path}${location}`;
}

export type KnownArtifactMatcher = {
  /**
   * Returns the normalized link target for a registered artifact, delivery
   * directory, or file sharing a registered delivery directory. Unknown values
   * return undefined so Markdown keeps the conservative static fallback.
   */
  matches(value: string): string | undefined;
};

function normalizeArtifactPath(raw: string): { path: string; directory: boolean } | undefined {
  let path = raw.trim();
  if (!path || controlOrBackslash.test(path) || scheme.test(path) || path.startsWith("/")) return;
  path = path.replace(/^\.\//, "");
  const directory = path.endsWith("/");
  path = path.replace(/\/+$/, "");
  if (!path || elidedSegment.test(path) || /[\\*?#:]/.test(path)) return;
  const parts = path.split("/");
  if (parts.some((part) => !part || part === "." || part === ".." || part.toLowerCase() === ".git")) return;
  return { path, directory };
}

function pathSuffixes(path: string) {
  const parts = path.split("/");
  const suffixes: string[] = [];
  for (let index = 0; index < parts.length; index++) {
    suffixes.push(parts.slice(index).join("/"));
  }
  return suffixes;
}

function addKnownDirectory(directories: Set<string>, path: string) {
  for (const suffix of pathSuffixes(path)) directories.add(suffix);
}

function parseKnownLink(value: string): { path: string; directory: boolean; locator: string } | undefined {
  const trimmed = value.trim();
  if (!trimmed || controlOrBackslash.test(trimmed)) return;
  if (/^(?:\/|\.{1,2}\/|~)/.test(trimmed) || trimmed.includes("://")) return;
  if (/[*?;|&<>$`{}]/.test(trimmed)) return;
  let path = trimmed;
  let hashLocator: { line?: number; column?: number } | undefined;
  const hashIndex = path.lastIndexOf("#");
  if (hashIndex >= 0) {
    const hash = positionHash.exec(path.slice(hashIndex));
    if (!hash) return;
    hashLocator = { line: positivePosition(hash[1]), column: positivePosition(hash[2]) };
    path = path.slice(0, hashIndex);
  }
  let locator = "";
  const suffix = positionSuffix.exec(path);
  if (suffix) {
    path = path.slice(0, suffix.index);
    const line = positivePosition(suffix[1]);
    const column = positivePosition(suffix[2]);
    locator = line ? `:${line}${column ? `:${column}` : ""}` : "";
  } else if (hashLocator?.line) {
    locator = `:${hashLocator.line}${hashLocator.column ? `:${hashLocator.column}` : ""}`;
  }
  if (!path || path.includes(":") || path.includes("#") || path.includes("?") || scheme.test(path)) return;
  const directory = path.endsWith("/");
  const bare = directory ? path.slice(0, -1) : path;
  if (!bare || elidedSegment.test(bare)) return;
  const parts = bare.split("/");
  if (parts.some((part) => !part || part === "." || part === ".." || part.toLowerCase() === ".git")) return;
  if (directory && locator) return;
  return { path: bare, directory, locator };
}

function isConservativeRelativePath(path: string) {
  if (/\s/.test(path) || /[\[\]{}]/.test(path)) return false;
  const parts = path.split("/");
  if (parts.some((part) => part.startsWith("-"))) return false;
  return !hostname.test(parts[0]);
}

export function createKnownArtifactMatcher(artifacts: readonly ConversationArtifact[]): KnownArtifactMatcher {
  const files = new Set<string>();
  const directories = new Set<string>();
  const deliveryDirectories = new Set<string>();
  for (const artifact of artifacts) {
    if (!artifact || typeof artifact.path !== "string" || artifact.exists === false) continue;
    const normalized = normalizeArtifactPath(artifact.path);
    if (!normalized) continue;
    const { path, directory } = normalized;
    const parts = path.split("/");
    const delivery = artifact.source !== "antigravity" && artifact.role !== "referenced";
    if (!directory) {
      for (const suffix of pathSuffixes(path)) files.add(suffix);
    }
    const ancestors: string[] = [];
    if (directory) ancestors.push(path);
    for (let index = parts.length - 1; index > 0; index--) {
      ancestors.push(parts.slice(0, index).join("/"));
    }
    for (const ancestor of ancestors) {
      addKnownDirectory(directories, ancestor);
      if (delivery) addKnownDirectory(deliveryDirectories, ancestor);
    }
    if (directory) {
      addKnownDirectory(directories, path);
      if (delivery) addKnownDirectory(deliveryDirectories, path);
    }
  }
  return {
    matches(value: string): string | undefined {
      const parsed = parseKnownLink(value);
      if (!parsed) return;
      const { path, directory, locator } = parsed;
      const target = `${path}${directory ? "/" : ""}${locator}`;
      if (!directory && files.has(path)) return target;
      if (directories.has(path)) return target;
      if (directory) return;
      const slash = path.lastIndexOf("/");
      if (slash <= 0) return;
      const parent = path.slice(0, slash);
      if (!deliveryDirectories.has(parent) || !isConservativeRelativePath(path)) return;
      return target;
    },
  };
}

// Only autolink standalone absolute paths with a known root or a source position.
export function proseConversationFiles(text: string): { index: number; label: string; target: string }[] {
  const files: { index: number; label: string; target: string }[] = [];
  for (const match of text.matchAll(/(^|[\s(["'])(\/[^\s<>"'`]+)/g)) {
    const raw = match[2];
    const punctuation = raw.search(/[^!-~]/u);
    const source = punctuation > 0 && scriptPunctuation.test(raw.charAt(punctuation))
      ? raw.slice(0, punctuation) : raw;
    let parens = 0;
    let brackets = 0;
    for (const character of source) {
      if (character === "(") parens++;
      if (character === ")") parens--;
      if (character === "[") brackets++;
      if (character === "]") brackets--;
    }
    let end = source.length;
    while (end > 0) {
      const character = source[end - 1];
      if (character === ")" && parens < 0) parens++;
      else if (character === "]" && brackets < 0) brackets++;
      else if (!".,;!?:".includes(character)) break;
      end--;
    }
    const label = source.slice(0, end);
    if (label.endsWith("/") && source.startsWith("...", end)) continue;
    const withPosition = positionSuffix.test(label) || positionHash.test(label.slice(label.lastIndexOf("#")));
    const basename = label.split("/").at(-1) ?? "";
    if (!withPosition && (!proseRoot.test(label) || (!filename.test(basename) && !commonFilename.test(basename)))) continue;
    const target = conversationFileTarget(label);
    if (target) files.push({ index: match.index + match[1].length, label, target });
  }
  return files;
}
