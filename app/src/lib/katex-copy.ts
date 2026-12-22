import type { ClipboardEvent as ReactClipboardEvent } from "react";

function elementFor(node: Node) {
  return node instanceof Element ? node : node.parentElement;
}

// A detached fragment has no innerText layout. Keep block boundaries across
// wrappers (e.g. thead/tbody) without inserting the copy into the live DOM.
function fragmentText(fragment: DocumentFragment) {
  let text = "";
  let breakPending = false;
  function append(value: string) {
    if (!value) return;
    if (breakPending && text && !text.endsWith("\n")) text += "\n";
    breakPending = false;
    text += value;
  }
  function visit(node: Node) {
    if (node.nodeType === Node.TEXT_NODE) return append(node.textContent ?? "");
    if (!(node instanceof Element) || node.matches(".katex-mathml, .md-code-head, .md-actions, [hidden]")) return;
    if (node.matches("br")) return append("\n");
    if (node.matches("td + td, th + th")) append("\t");
    const block = node.matches("p, li, pre, tr, blockquote, h1, h2, h3, h4, h5, h6, summary, .katex-display");
    if (block) breakPending = true;
    if (node.matches("details:not([open])")) {
      const summary = node.querySelector(":scope > summary");
      if (summary) visit(summary);
    } else {
      node.childNodes.forEach(visit);
    }
    if (block) breakPending = true;
  }
  fragment.childNodes.forEach(visit);
  return text;
}

// Return undefined when the browser should keep its native copy formats.
function mathSelection(range: Range): string | undefined {
  const root = elementFor(range.commonAncestorContainer);
  if (!root) return;
  const inside = root.closest(".katex");
  const originals = inside ? [inside] : Array.from(root.querySelectorAll(".katex")).filter(node => range.intersectsNode(node));
  if (!originals.some(node => node.checkVisibility() && !node.closest("details:not([open]) > :not(summary)"))) return;

  const fragment = range.cloneContents();
  // cloneContents omits the common ancestor. Match against the original
  // visual layer, even when the selection starts after the hidden annotation.
  const copies = inside ? [fragment] : Array.from(fragment.querySelectorAll(".katex"));
  copies.forEach((copy, i) => {
    const original = originals[i];
    const visual = original?.querySelector(".katex-html");
    const tex = original?.querySelector('annotation[encoding="application/x-tex"]')?.textContent;
    if (!visual || !tex?.trim()) return;
    const selected = copy.querySelector(".katex-html") ?? copy;
    // A partial formula may still contain its whole annotation.
    if (selected.textContent !== visual.textContent) return;
    const delimiter = original.closest(".katex-display") ? "$$" : "$";
    copy.replaceChildren(delimiter + tex + delimiter);
  });
  return fragmentText(fragment);
}

export function extractCleanSelectionText(selection: Selection, container?: HTMLElement | null): string {
  if (!selection.rangeCount || selection.isCollapsed) return "";
  if (container && (!container.contains(selection.anchorNode) || !container.contains(selection.focusNode))) return "";
  return mathSelection(selection.getRangeAt(0)) ?? selection.toString();
}

export function handleMarkdownCopy(event: ClipboardEvent | ReactClipboardEvent) {
  const selection = window.getSelection();
  if (event.defaultPrevented || !event.clipboardData || !selection?.rangeCount || selection.isCollapsed) return;
  // Crossing Markdown hosts can include folded tool output and application
  // controls. Keep the browser's visibility-aware copy in that case.
  const host = event.currentTarget;
  if (host instanceof HTMLElement && !host.contains(selection.getRangeAt(0).commonAncestorContainer)) return;
  const text = mathSelection(selection.getRangeAt(0));
  if (text === undefined) return;
  event.clipboardData.setData("text/plain", text);
  event.preventDefault();
}
