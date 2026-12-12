import { useSyncExternalStore } from "react";
import {
  captureShortcutOptions, defaultCaptureShortcut, readAppShortcuts, type AppShortcuts, type ComposerSendKey,
} from "./shortcuts";

const themes = ["system", "light", "dark"] as const;
const languages = ["system", "zh-CN", "en"] as const;
const fonts = ["system", "serif", "mono"] as const;
const textSizes = ["small", "default", "large"] as const;
const runningSendBehaviors = ["queue", "immediate"] as const;
const composerSendKeys: readonly ComposerSendKey[] = ["enter", "modEnter"];

export type Preferences = {
  theme: (typeof themes)[number];
  language: (typeof languages)[number];
  font: (typeof fonts)[number];
  textSize: (typeof textSizes)[number];
  showSidebarGroups: boolean;
  showSidebarAgents: boolean;
  composerSendKey: ComposerSendKey;
  runningSendBehavior: (typeof runningSendBehaviors)[number];
  captureShortcut: string;
  shortcuts: AppShortcuts;
};

const defaults: Preferences = {
  theme: "dark",
  language: "zh-CN",
  font: "system",
  textSize: "default",
  showSidebarGroups: false,
  showSidebarAgents: false,
  composerSendKey: "enter",
  runningSendBehavior: "queue",
  captureShortcut: defaultCaptureShortcut,
  shortcuts: readAppShortcuts(),
};
const key = "agenta.interface-preferences";
const listeners = new Set<() => void>();
const systemDark = window.matchMedia("(prefers-color-scheme: dark)");

function choice<T extends string>(value: unknown, choices: readonly T[], fallback: T): T {
  return choices.find((entry) => entry === value) ?? fallback;
}

function readPreferences(): Preferences | null {
  try {
    const data = JSON.parse(localStorage.getItem(key) ?? "null") as Partial<Preferences> | null;
    if (!data) return null;
    return {
      theme: choice(data.theme, themes, defaults.theme),
      language: choice(data.language, languages, defaults.language),
      font: choice(data.font, fonts, defaults.font),
      textSize: choice(data.textSize, textSizes, defaults.textSize),
      showSidebarGroups: typeof data.showSidebarGroups === "boolean" ? data.showSidebarGroups : defaults.showSidebarGroups,
      showSidebarAgents: typeof data.showSidebarAgents === "boolean" ? data.showSidebarAgents : defaults.showSidebarAgents,
      composerSendKey: choice(data.composerSendKey, composerSendKeys, defaults.composerSendKey),
      runningSendBehavior: choice(data.runningSendBehavior, runningSendBehaviors, defaults.runningSendBehavior),
      captureShortcut: choice(data.captureShortcut, captureShortcutOptions, defaults.captureShortcut),
      shortcuts: readAppShortcuts(data.shortcuts),
    };
  } catch {
    return null;
  }
}

let saved = readPreferences();
let legacyTheme = defaults.theme;
let preferences = saved ?? defaults;

export function interfaceLanguage(): "zh-CN" | "en" {
  if (preferences.language !== "system") return preferences.language;
  return navigator.language.toLowerCase().startsWith("zh") ? "zh-CN" : "en";
}

function applyPreferences() {
  const root = document.documentElement;
  root.dataset.colorScheme = preferences.theme === "system"
    ? systemDark.matches ? "dark" : "light"
    : preferences.theme;
  root.dataset.font = preferences.font;
  root.dataset.textSize = preferences.textSize;
  const language = interfaceLanguage();
  root.lang = language;
  window.agenta?.updateInterfacePreferences?.(preferences.theme, language);
}

function publish(next: Preferences) {
  preferences = next;
  applyPreferences();
  listeners.forEach((listener) => listener());
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function usePreferences() {
  return useSyncExternalStore(subscribe, () => preferences);
}

export function updatePreferences(change: Partial<Preferences>) {
  saved = { ...preferences, ...change };
  try {
    localStorage.setItem(key, JSON.stringify(saved));
  } catch {
    // Keep the choice for this window when storage is unavailable.
  }
  publish(saved);
}

export function applyLegacyTheme(theme: string | undefined) {
  legacyTheme = choice(theme, themes, defaults.theme);
  if (!saved && legacyTheme !== preferences.theme) publish({ ...defaults, theme: legacyTheme });
}

applyPreferences();
window.addEventListener("storage", (event) => {
  if (event.key !== key && event.key !== null) return;
  saved = readPreferences();
  publish(saved ?? { ...defaults, theme: legacyTheme });
});
window.addEventListener("languagechange", () => {
  if (preferences.language === "system") publish({ ...preferences });
});
systemDark.addEventListener("change", () => {
  if (preferences.theme === "system") applyPreferences();
});
