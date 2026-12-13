// Agents usually title their submission, session and request after the Todo
// itself. Repeating that text under the Todo title adds noise, not information.
// Kept dependency-free so Node can unit test it without the app bundler.
export function echoesTodoTitle(text: string | null | undefined, todoTitle: string) {
  const normalize = (value: string) => value.replace(/[\s「」"'“”：:·.。…]+/g, "").toLowerCase();
  const candidate = normalize(text ?? "");
  const title = normalize(todoTitle);
  if (!candidate || !title) return false;
  // Short fragments like "修复" match many titles by accident; require a real prefix.
  return candidate === title || (candidate.length >= 8 && title.startsWith(candidate)) ||
    (title.length >= 8 && candidate.startsWith(title));
}
