import { Extension } from "@tiptap/react";
import type { Node } from "@tiptap/pm/model";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import { Decoration, DecorationSet, type EditorView } from "@tiptap/pm/view";
import { skillMentionRanges } from "../lib/skillMentions";
import { t } from "../lib/i18n";

type SkillTokens = {
  names: ReadonlySet<string>;
  decorations: DecorationSet;
  deferred: boolean;
};

const tokens = new PluginKey<SkillTokens>("conversationSkillTokens");

function decorate(doc: Node, names: ReadonlySet<string>) {
  if (!names.size) return DecorationSet.empty;
  // Pad over block boundaries, hard breaks and code. This keeps the matcher's UTF-16
  // offsets equal to PM positions and lets it see literal fences spanning paragraphs.
  let text = "";
  doc.descendants((node, pos) => {
    if (node.type.spec.code) return false;
    if (!node.text || node.marks.some((mark) => mark.type.spec.code)) return;
    text += "\n".repeat(pos - text.length) + node.text;
  });
  const decorations = skillMentionRanges(text, names).map(({ from, to, name }) =>
    Decoration.inline(from, to, {
      class: "conversation-skill-token", "data-skill-name": name,
      title: t("查看技能 {0}", name), role: "button", tabindex: "0", "aria-haspopup": "dialog",
    }));
  return DecorationSet.create(doc, decorations);
}

export function promptSkillTokens(isComposing: () => boolean) {
  return Extension.create({
    name: "conversationSkillTokens",
    addProseMirrorPlugins() {
      return [new Plugin<SkillTokens>({
        key: tokens,
        state: {
          init: () => ({ names: new Set<string>(), decorations: DecorationSet.empty, deferred: false }),
          apply(tr, previous) {
            const update: ReadonlySet<string> | undefined = tr.getMeta(tokens);
            if (!update && (!tr.docChanged || (!previous.names.size && !previous.deferred))) return previous;
            const names = update ?? previous.names;
            if (isComposing()) {
              // Keep the IME's DOM text node intact until the composition commits.
              return { names, decorations: previous.decorations.map(tr.mapping, tr.doc), deferred: true };
            }
            return { names, decorations: decorate(tr.doc, names), deferred: false };
          },
        },
        props: { decorations: (state) => tokens.getState(state)?.decorations },
      })];
    },
  });
}

export function updatePromptSkills(view: EditorView, skillNames?: readonly string[]) {
  const current = tokens.getState(view.state);
  const names = new Set(skillNames);
  if (current && current.names.size === names.size && [...names].every((name) => current.names.has(name))) return;
  view.dispatch(view.state.tr.setMeta(tokens, names).setMeta("addToHistory", false));
}

export function finishSkillComposition(view: EditorView) {
  if (!tokens.getState(view.state)?.deferred) return;
  // ProseMirror flushes the last input after the compositionend listener returns.
  requestAnimationFrame(() => {
    if (view.isDestroyed || view.composing) return;
    const current = tokens.getState(view.state);
    if (current?.deferred) view.dispatch(view.state.tr.setMeta(tokens, current.names).setMeta("addToHistory", false));
  });
}
