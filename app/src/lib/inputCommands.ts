import type { InputCommand } from "../protocol";

export function matchInputCommand(text: string, commands: readonly InputCommand[]) {
  const input = text.replace(/^\p{White_Space}+/u, "");
  let match: { command: InputCommand; prefix: string } | undefined;
  for (const command of commands) {
    for (const prefix of [command.trigger, ...command.aliases]) {
      if (!prefix || !input.startsWith(prefix) || (match && prefix.length < match.prefix.length)) continue;
      const next = input[prefix.length];
      const acceptsAdjacent = !prefix.startsWith("/") && /[\u3400-\u9fff]$/u.test(prefix);
      if (!next || /[\p{White_Space}:：]/u.test(next) || acceptsAdjacent) {
        match = { command, prefix };
      }
    }
  }
  if (!match) return undefined;
  const content = input.slice(match.prefix.length)
    .replace(/^[\p{White_Space}:：]+/u, "")
    .replace(/\p{White_Space}+$/u, "");
  return { action: match.command.action, content };
}

export function suggestInputCommands(text: string, commands: readonly InputCommand[]) {
  const query = text.replace(/^\p{White_Space}+/u, "");
  if (!/^\/[^\p{White_Space}:：]*$/u.test(query)) return [];
  return commands.flatMap(({ trigger, aliases, action }) => [trigger, ...aliases]
    .filter((prefix) => prefix.startsWith(query))
    .map((prefix) => ({ prefix, action })));
}
