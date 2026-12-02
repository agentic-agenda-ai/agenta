const controlOrBackslash = /[\u0000-\u001f\u007f\\]/;
const scheme = /^[a-z][a-z\d+.-]*:/i;

export function externalConversationUrl(value: string): string | undefined {
  const target = value.trim();
  if (!/^https?:\/\//i.test(target) || controlOrBackslash.test(target)) return;
  const url = URL.parse(target);
  if (url && !url.username && !url.password) return url.href;
}

export function conversationFileTarget(value: string, encoded = false): string | undefined {
  const target = value.trim().replace(/#L\d+(?:-L\d+)?$/i, "");
  if (/^file:\/\/\/(?!\/)/i.test(target) && !controlOrBackslash.test(target)) {
    const url = URL.parse(target);
    if (url && !url.host) return url.href;
    return;
  }

  let path = target;
  if (encoded) {
    try { path = decodeURIComponent(path); } catch { /* A filename may include a literal percent sign. */ }
  }
  const withoutLocation = path.replace(/:\d+(?::\d+)?$/, "");
  if (controlOrBackslash.test(path) || scheme.test(withoutLocation) || /^(?:\/\/|[?#])/.test(path)) return;
  if (/[/.]/.test(withoutLocation)) return path.replace(/(:\d+):\d+$/, "$1");
}
