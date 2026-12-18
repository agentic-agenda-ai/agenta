import type { Nodes } from "mdast";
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

function collectText(node: Nodes, parts: string[]) {
  switch (node.type) {
    case "definition": case "footnoteDefinition": case "html": return;
    case "text": parts.push(cleanProseText(node.value)); return;
    case "inlineCode": case "inlineMath": parts.push(node.value); return;
    case "code": case "math": parts.push(node.value, "\n"); return;
    case "image": case "imageReference": parts.push(node.alt ?? ""); return;
    case "break": case "thematicBreak": parts.push("\n"); return;
  }
  if ("children" in node) {
    for (const child of node.children) collectText(child, parts);
    if (node.type === "tableCell") parts.push(" ");
    if (["paragraph", "heading", "listItem", "tableRow"].includes(node.type)) parts.push("\n");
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
  for (const node of parseConversationMarkdown(slice).children) {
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
