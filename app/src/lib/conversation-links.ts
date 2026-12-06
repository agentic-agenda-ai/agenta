const controlOrBackslash = /[\u0000-\u001f\u007f\\]/;
const scheme = /^[a-z][a-z\d+.-]*:/i;
// Location syntax from T3 Code's packages/shared/src/fileLinks.ts (docs/licenses/t3code.txt).
const positionHash = /#L(\d+)(?:C(\d+)|-L?\d+)?$/i;

export function externalConversationUrl(value: string): string | undefined {
  const target = value.trim();
  if (!/^https?:\/\//i.test(target) || controlOrBackslash.test(target)) return;
  const url = URL.parse(target);
  if (url && !url.username && !url.password) return url.href;
}

export function conversationFileTarget(value: string, encoded = false): string | undefined {
  const link = value.trim();
  const position = positionHash.exec(link);
  const target = position ? link.slice(0, position.index) : link;
  const location = position?.[1] && Number(position[1]) > 0
    ? `:${position[1]}${position[2] && Number(position[2]) > 0 ? `:${position[2]}` : ""}` : "";
  if (/^file:\/\/\/(?!\/)/i.test(target) && !controlOrBackslash.test(target)) {
    const url = URL.parse(target);
    if (url && !url.host) {
      url.pathname += location;
      return url.href;
    }
    return;
  }

  let path = target;
  if (encoded) {
    try { path = decodeURIComponent(path.replace(/%(?![0-9a-f]{2})/gi, "%25")); } catch { /* Keep an undecodable filename. */ }
  }
  const withoutLocation = path.replace(/:\d+(?::\d+)?$/, "");
  if (controlOrBackslash.test(path) || scheme.test(withoutLocation) || /^(?:\/\/|[?#])/.test(path)) return;
  if (/[/.]/.test(withoutLocation)) return `${path}${location}`;
}
