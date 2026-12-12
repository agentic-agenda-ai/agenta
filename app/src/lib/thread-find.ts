// Search folding and block boundaries adapted from T3 Code (MIT).
// https://github.com/pingdotgg/t3code/blob/4b2f05abc3b7ba6f5d3e291af7f7707ff2dfe73a/packages/shared/src/threadSearch.ts
// https://github.com/pingdotgg/t3code/blob/4b2f05abc3b7ba6f5d3e291af7f7707ff2dfe73a/packages/shared/src/threadFindBlockTags.ts
const blockTags = new Set([
  "address", "article", "aside", "blockquote", "br", "dd", "details", "div", "dl", "dt",
  "figcaption", "figure", "footer", "h1", "h2", "h3", "h4", "h5", "h6", "header", "hr",
  "li", "main", "nav", "ol", "p", "pre", "section", "summary", "table", "tbody", "td", "th",
  "thead", "tr", "ul",
]);

export const threadFindTextSelector = "[data-thread-find-text]";
const ignore = "[data-thread-find-ignore], [role='toolbar'], [hidden], [aria-hidden='true'], .sr-only";

const foldCharacters = (text: string) =>
  text.replace(/ς/g, "σ").replace(/[‘’]/g, "'").replace(/[“”]/g, '"');

function foldThreadSearchCase(text: string): string {
  const lowered = foldCharacters(text.toLowerCase());
  if (lowered.length === text.length) return lowered;

  let folded = "";
  for (const character of text) {
    // Lowercasing İ adds a combining dot. Preserve the original DOM offsets.
    const loweredCharacter = foldCharacters(character.toLowerCase()).replace("i\u0307", "i");
    folded += loweredCharacter.length === character.length ? loweredCharacter : character;
  }
  return folded;
}

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export function findThreadText(text: string, query: string) {
  const needle = foldThreadSearchCase(query.trim());
  if (!text || !needle) return [];

  const haystack = foldThreadSearchCase(text);
  const words = needle.split(/\s+/);
  if (words.length > 1) {
    return Array.from(haystack.matchAll(new RegExp(words.map(escapeRegExp).join("\\s+"), "g")),
      (match) => ({ offset: match.index, length: match[0].length }));
  }

  const results: Array<{ offset: number; length: number }> = [];
  for (let offset = haystack.indexOf(needle); offset >= 0; offset = haystack.indexOf(needle, offset + needle.length)) {
    results.push({ offset, length: needle.length });
  }
  return results;
}

type TextRun = { text: string; nodes: Array<{ node: Text; start: number; end: number }> };

// A phrase spans inline formatting and syntax tokens. A block starts a new run.
function collectTextRuns(scope: Element) {
  const runs: TextRun[] = [];
  let run: TextRun = { text: "", nodes: [] };
  function flush() {
    if (run.nodes.length) runs.push(run);
    run = { text: "", nodes: [] };
  }
  function visit(node: Node) {
    if (node.nodeType === Node.TEXT_NODE) {
      const text = node.textContent;
      if (text) {
        const start = run.text.length;
        run.text += text;
        run.nodes.push({ node: node as Text, start, end: run.text.length });
      }
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const element = node as Element;
    if (element.matches("svg")) return;
    if (element.matches(ignore)) {
      flush();
      return;
    }
    const block = blockTags.has(element.localName);
    if (block) flush();
    for (const child of element.childNodes) visit(child);
    if (block) flush();
  }
  visit(scope);
  flush();
  return runs;
}

function nodeEndingAfter(nodes: TextRun["nodes"], offset: number) {
  let low = 0;
  let high = nodes.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (nodes[mid].end > offset) high = mid;
    else low = mid + 1;
  }
  return nodes[low];
}

export type ThreadFindMatch = { range: Range; row: Element; occurrence: number };

export function collectThreadFindMatches(container: HTMLElement, query: string): ThreadFindMatch[] {
  if (!query.trim()) return [];
  const matches: ThreadFindMatch[] = [];
  const hitsByRow = new Map<Element, number>();
  for (const scope of container.querySelectorAll(threadFindTextSelector)) {
    if (scope.parentElement?.closest(threadFindTextSelector) || scope.closest(ignore)) continue;
    const row = scope.closest("[data-message-seq]") ?? scope;
    for (const run of collectTextRuns(scope)) {
      for (const { offset, length } of findThreadText(run.text, query)) {
        const start = nodeEndingAfter(run.nodes, offset);
        const end = nodeEndingAfter(run.nodes, offset + length - 1);
        const range = container.ownerDocument.createRange();
        range.setStart(start.node, offset - start.start);
        range.setEnd(end.node, offset + length - end.start);
        const occurrence = hitsByRow.get(row) ?? 0;
        matches.push({ range, row, occurrence });
        hitsByRow.set(row, occurrence + 1);
      }
    }
  }
  return matches;
}
