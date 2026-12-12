import { CircleAlertIcon } from "lucide-react";
import { useId, useState } from "react";
import { t } from "../../lib/i18n";
import { ComposerBanner } from "./ComposerBanner";

export function ConversationSendNotice({ message, detail, recover, recoveryDisabled }: {
  message?: string;
  detail?: string;
  recover?: () => void;
  recoveryDisabled?: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const detailId = useId();
  return (
    <ComposerBanner.Root detached variant={message ? "error" : "default"} className="composer-send-notice">
      <div className="composer-send-notice-row">
        <div className="composer-send-notice-message" role={message ? "alert" : "status"}>
          {message ? <CircleAlertIcon aria-hidden="true" /> : null}
          <span>{message ?? t("有未发送的草稿。")}</span>
        </div>
        {recover ? (
          <button type="button" className="ghost-button" disabled={recoveryDisabled}
            data-tooltip={recoveryDisabled ? t("请先腾出草稿或暂存位置。") : undefined} onClick={recover}>
            {t("取回草稿")}
          </button>
        ) : null}
        {detail ? (
          <button type="button" className="ghost-button" aria-expanded={expanded} aria-controls={detailId}
            onClick={() => setExpanded((value) => !value)}>
            {t(expanded ? "收起详情" : "详情")}
          </button>
        ) : null}
      </div>
      {detail ? <pre id={detailId} hidden={!expanded}>{detail}</pre> : null}
    </ComposerBanner.Root>
  );
}
