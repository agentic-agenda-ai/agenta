import { RuleType, type MarkdownToJSX } from "markdown-to-jsx/react";
// @ts-expect-error This module is loaded directly by Node tests, which require the .ts extension.
import { parseConversationMarkdown } from "./conversation-markdown.ts";
import type { TimelineEntry } from "./timeline.ts";

export type ConversationTurn = {
  seq: number;
  prompt: string;
  reply: string;
  at: string;
};

// Long messages stream in on every frame; bound the source before parsing.
const rawSliceLimit = 8192;
const previewLimit = 200;
const previewParserOptions = {
  disableParsingRawHTML: true,
  disableFrontmatter: true,
  forceBlock: true,
  disableAutoLink: true,
};
const danglingStrong = /(^|[\s([{'"“‘])(\*\*|__|~~)(?=[\p{L}\p{N}])/gu;
const danglingCode = /(^|[\s([{'"“‘])(`+)(?=\S)/g;
const danglingLinkTarget = /(^|[\s([{'"“‘])(!?\[)([^\[\]]*)\]\([^)]*$/g;
const danglingLinkLabel = /(^|[\s([{'"“‘])(!?\[)(?=\S)([^\[\]]*)$/g;

// The raw slice can cut an inline span in half; strip only the leftover
// opening markers so prose previews stay readable without touching code.
function cleanProseText(text: string): string {
  return text
    .replace(danglingLinkTarget, "$1$3")
    .replace(danglingLinkLabel, "$1$3")
    .replace(danglingStrong, "$1")
    .replace(danglingCode, "$1");
}

function collectText(node: MarkdownToJSX.ASTNode, parts: string[]) {
  switch (node.type) {
    case RuleType.text:
      parts.push(cleanProseText(node.text));
      return;
    case RuleType.codeInline:
      parts.push(node.text);
      return;
    case RuleType.codeBlock:
      parts.push(node.text);
      parts.push("\n");
      return;
    case RuleType.textFormatted:
    case RuleType.link:
      for (const child of node.children) collectText(child, parts);
      return;
    case RuleType.paragraph:
    case RuleType.heading:
    case RuleType.blockQuote:
      for (const child of node.children) collectText(child, parts);
      parts.push("\n");
      return;
    case RuleType.orderedList:
    case RuleType.unorderedList:
      for (const item of node.items) {
        for (const child of item) collectText(child, parts);
        parts.push("\n");
      }
      return;
    case RuleType.table:
      for (const cell of node.header) {
        for (const child of cell) collectText(child, parts);
        parts.push(" ");
      }
      parts.push("\n");
      for (const row of node.cells) {
        for (const cell of row) {
          for (const child of cell) collectText(child, parts);
          parts.push(" ");
        }
        parts.push("\n");
      }
      return;
    case RuleType.image:
      // Alt text only: previews must not expose or load external image URLs.
      if (node.alt) parts.push(node.alt);
      return;
    case RuleType.breakLine:
    case RuleType.breakThematic:
      parts.push("\n");
      return;
    case RuleType.htmlBlock:
      for (const child of node.children ?? []) collectText(child, parts);
      return;
    case RuleType.gfmTask:
    case RuleType.footnote:
    case RuleType.footnoteReference:
    case RuleType.frontmatter:
    case RuleType.htmlComment:
    case RuleType.htmlSelfClosing:
    case RuleType.ref:
    case RuleType.refCollection:
      return;
    default:
      return;
  }
}

function finishPreview(text: string): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (!normalized || normalized.length <= previewLimit) return normalized;
  const chars = Array.from(normalized);
  if (chars.length <= previewLimit) return normalized;
  return `${chars.slice(0, previewLimit - 1).join("").trimEnd()}…`;
}

function markdownPreview(text: string | undefined): string {
  if (typeof text !== "string" || !text) return "";
  const slice = text.slice(0, rawSliceLimit);
  if (!slice.trim()) return "";
  const parts: string[] = [];
  for (const node of parseConversationMarkdown(slice, previewParserOptions)) {
    collectText(node, parts);
  }
  return finishPreview(parts.join(""));
}

function attachmentPreview(entry: Extract<TimelineEntry, { kind: "user" }>): string {
  const names = entry.attachments
    .map((file) => file.name.trim())
    .filter(Boolean);
  return names.length ? finishPreview(names.join(", ")) : "";
}

export function conversationTurns(timeline: readonly TimelineEntry[]): ConversationTurn[] {
  const turns: ConversationTurn[] = [];
  let replies: string[] | undefined;

  for (const entry of timeline) {
    if (entry.kind === "user") {
      // Streaming updates rebuild the timeline. Parse Markdown only for the
      // hovered/focused turn, and only until we find a usable reply.
      const answers: string[] = [];
      replies = answers;
      let prompt: string | undefined;
      let reply: string | undefined;
      turns.push({
        seq: entry.seq,
        at: entry.at,
        get prompt() {
          const text = entry.questionAnswer ? entry.questionAnswer.answer : entry.text;
          return prompt ??= markdownPreview(text) || attachmentPreview(entry);
        },
        get reply() {
          if (reply !== undefined) return reply;
          for (let i = answers.length - 1; i >= 0; i--) {
            reply = markdownPreview(answers[i]);
            if (reply) return reply;
          }
          return reply = "";
        },
      });
    } else if (entry.kind === "assistant" && !entry.midTurnAsync) {
      replies?.push(entry.text);
    }
  }

  return turns;
}
