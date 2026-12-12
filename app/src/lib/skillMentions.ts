// File and PR searches allow spaces. A skill ends as soon as the user
// continues the sentence, including punctuation or unspaced Chinese text.
const referenceTrigger = /(?:^|\s)([@#])((?!\s)[^@#$\n]*|)$/;
const skillTrigger = /(?<![a-zA-Z0-9_$\\/@=])(\$)((?:[a-zA-Z_][a-zA-Z0-9_-]*)?)$/;

export function inlineComposerTrigger(beforeCursor: string) {
  return skillTrigger.exec(beforeCursor) ?? referenceTrigger.exec(beforeCursor);
}

export function insertSkill(text: string, start: number, cursor: number, name: string) {
  const before = text.slice(0, start);
  // Editing an existing mention replaces the rest of that identifier only.
  const rest = text.slice(cursor);
  const after = start < cursor ? rest.replace(/^[a-zA-Z0-9_-]+/, "") : rest;
  const prefix = before && !/\s$/.test(before) ? " " : "";
  const suffix = /^[\s，。！？、：；,.!?:;]/.test(after) ? "" : " ";
  const inserted = before + prefix + "$" + name + suffix;
  return { text: inserted + after, cursor: inserted.length + (after.startsWith(" ") ? 1 : 0) };
}

export type SkillRange = { from: number; to: number; name: string };

export function skillMentionRanges(text: string, names: ReadonlySet<string>): SkillRange[] {
  if (!names.size || !text.includes("$")) return [];
  const ranges: SkillRange[] = [];
  // Return offsets in the original input. Never convert the saved Markdown
  // or the text used for copying, history recall and message edits.
  const tokens = /(^[ \t]*(?:`{3,}|~{3,}))[^\n]*|(`+)[^`\n]*\2|(?<![a-zA-Z0-9_$\\/@=])\$([a-zA-Z_][a-zA-Z0-9_-]*)(?![a-zA-Z0-9_$/@=\\-]|[.+][a-zA-Z0-9_-])/gm;
  let fence: string | undefined;
  for (const match of text.matchAll(tokens)) {
    if (match[1]) {
      const marker = match[1].trim();
      if (!fence) fence = marker;
      else if (marker.startsWith(fence) && !match[0].trim().slice(marker.length).trim()) fence = undefined;
    } else if (!fence && match[3] && /[a-z-]/.test(match[3]) && names.has(match[3])) {
      if (match[3].toLowerCase() === "env" && text[match.index + match[0].length] === ":") continue;
      ranges.push({ from: match.index, to: match.index + match[0].length, name: match[3] });
    }
  }
  return ranges;
}
