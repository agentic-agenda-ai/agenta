import { ArrowUpIcon, CornerUpRightIcon, ListPlusIcon } from "lucide-react";
import { useEffect, useState } from "react";
import { t } from "../../lib/i18n";

export type ComposerSendAction = "message" | "queue" | "steer";

const actionIcons = { message: ArrowUpIcon, queue: ListPlusIcon, steer: CornerUpRightIcon };

export function ComposerSendButton({ action, alternate, labels, disabled, onSend }: {
  action: ComposerSendAction;
  alternate?: ComposerSendAction;
  labels: Record<ComposerSendAction, string>;
  disabled: boolean;
  onSend: (action: ComposerSendAction) => void;
}) {
  const [modified, setModified] = useState(false);
  useEffect(() => {
    const update = (event: KeyboardEvent) => setModified(event.metaKey || event.ctrlKey);
    const reset = () => setModified(false);
    window.addEventListener("keydown", update);
    window.addEventListener("keyup", update);
    window.addEventListener("blur", reset);
    return () => {
      window.removeEventListener("keydown", update);
      window.removeEventListener("keyup", update);
      window.removeEventListener("blur", reset);
    };
  }, []);

  const active = modified && alternate ? alternate : action;
  const Icon = actionIcons[active];
  const otherAction = active === action ? alternate : action;
  const apple = /Mac|iPhone|iPad/.test(navigator.platform);
  const shortcut = modified ? "Enter" : apple ? "⌘↵" : "Ctrl+Enter";
  const clickHint = modified ? t("点击") : t(apple ? "⌘ 点击" : "Ctrl 点击");

  return (
    <button type="button" className="send-button" data-action={active}
      aria-label={labels[active]} data-tooltip={labels[active]}
      data-tooltip-detail={otherAction ? t("{0} 或 {1} · {2}", shortcut, clickHint, labels[otherAction]) : undefined}
      disabled={disabled}
      onClick={(event) => onSend((event.metaKey || event.ctrlKey) && alternate ? alternate : action)}>
      <Icon className="size-4 stroke-[2.1]" aria-hidden="true" />
    </button>
  );
}
