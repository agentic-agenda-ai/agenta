import captureShortcutOptions from "../../electron/capture-shortcuts.json";

export { captureShortcutOptions };

export const defaultCaptureShortcut = captureShortcutOptions[0];

export const appShortcutOptions = {
  search: ["Mod+K", "Mod+Shift+J", ""],
  find: ["Mod+F", "Mod+Shift+F", ""],
  model: ["Mod+Shift+M", "Mod+Shift+L", ""],
  editQueued: ["Alt+ArrowUp", "Mod+Alt+ArrowUp", ""],
  sendQueued: ["Mod+Shift+Enter", "Mod+Shift+ArrowUp", ""],
} as const;

export type AppShortcut = keyof typeof appShortcutOptions;
export type AppShortcuts = Record<AppShortcut, string>;
export const appShortcutIds = Object.keys(appShortcutOptions) as AppShortcut[];

export function readAppShortcuts(value?: Partial<AppShortcuts>): AppShortcuts {
  return Object.fromEntries(appShortcutIds.map((action) => {
    const options: readonly string[] = appShortcutOptions[action];
    const saved = value?.[action];
    return [action, options.find((option) => option === saved) ?? options[0]];
  })) as AppShortcuts;
}

export const composerShortcuts = {
  enter: { send: "Enter", alternate: "Mod+Enter", newline: "Shift+Enter" },
  modEnter: { send: "Mod+Enter", alternate: "Mod+Alt+Enter", newline: "Enter" },
} as const;

export type ComposerSendKey = keyof typeof composerShortcuts;
export type ComposerShortcuts = (typeof composerShortcuts)[ComposerSendKey];
export type CaptureShortcutState = { shortcut: string; registered: boolean };

type ShortcutEvent = Pick<KeyboardEvent, "key" | "altKey" | "ctrlKey" | "metaKey" | "shiftKey"> & { code?: string };

export function matchesShortcut(event: ShortcutEvent, shortcut: string): boolean {
  if (!shortcut) return false;
  const parts = shortcut.split("+");
  const key = parts.pop();
  const mod = parts.includes("Mod");
  const correctKey = key === "Space"
    ? event.code === "Space" || event.key === " "
    : event.key.toLowerCase() === key?.toLowerCase();
  return correctKey &&
    event.altKey === parts.includes("Alt") &&
    event.shiftKey === parts.includes("Shift") &&
    (mod ? event.metaKey || event.ctrlKey : !event.metaKey && event.ctrlKey === parts.includes("Control"));
}

export const appleShortcuts = /Mac|iPhone|iPad/.test(navigator.platform);

const appleKeys: Record<string, string> = {
  Mod: "⌘", Control: "⌃", Alt: "⌥", Shift: "⇧", Enter: "↵", ArrowUp: "↑", ArrowDown: "↓",
};

export function shortcutLabel(shortcut: string): string {
  if (shortcut === "Enter") return shortcut;
  return shortcut.split("+").map((part) =>
    (appleShortcuts ? appleKeys[part] : part === "Mod" || part === "Control" ? "Ctrl" : undefined) ?? part
  ).join(appleShortcuts ? "" : "+");
}

export function shortcutAria(shortcut: string): string | undefined {
  if (!shortcut) return undefined;
  return shortcut.includes("Mod")
    ? `${shortcut.replace("Mod", "Meta")} ${shortcut.replace("Mod", "Control")}`
    : shortcut;
}
