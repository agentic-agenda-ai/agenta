import { interfaceLanguage } from "./preferences";
import english from "./messages.en.json";

const englishMessages: Readonly<Record<string, string>> = english;

export function t(message: string, ...values: unknown[]): string {
  const pattern = interfaceLanguage() === "en" ? englishMessages[message] ?? message : message;
  return values.length === 0 ? pattern : pattern.replace(/\{(\d+)\}/g, (token, index) => {
    return Number(index) < values.length ? String(values[Number(index)]) : token;
  });
}
