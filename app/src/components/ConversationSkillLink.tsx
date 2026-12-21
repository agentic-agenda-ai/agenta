import type { ReactNode } from "react";
import { t } from "../lib/i18n";

export type SkillLinks = {
  names: ReadonlySet<string>;
  byPath: ReadonlyMap<string, string>;
  open: (name: string, trigger: HTMLElement, afterClose?: () => void) => void;
};

export function ConversationSkillLink({ links, name, children }: {
  links: SkillLinks;
  name: string;
  children?: ReactNode;
}) {
  const title = t("查看技能 {0}", name);
  return (
    <button type="button" className="conversation-skill-token" data-skill-name={name}
      aria-label={title} data-tooltip={title} aria-haspopup="dialog"
      onClick={(event) => {
        const selection = window.getSelection();
        if (event.detail && selection && !selection.isCollapsed && selection.containsNode(event.currentTarget, true)) return;
        links.open(name, event.currentTarget);
      }}>
      {children ?? `$${name}`}
    </button>
  );
}
