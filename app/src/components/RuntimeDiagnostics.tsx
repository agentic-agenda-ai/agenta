import { useEffect, useRef, useState } from "react";
import { t } from "../lib/i18n";
import { copyTextWithFeedback } from "../lib/clipboard";
import type { ProtocolDriftCategory, ProtocolDriftRecord, RuntimeInfo } from "../protocol";
import { useApp } from "../state";

function categoryLabel(category: ProtocolDriftCategory) {
  switch (category) {
    case "unknown_item_type": return t("未知消息类型");
    case "unknown_item_field": return t("未知消息字段");
    case "unsupported_server_request": return t("未支持的服务端请求");
    case "unhandled_session_update": return t("未处理的会话更新");
    case "unhandled_notification": return t("未处理的协议通知");
  }
}

export function RuntimeDiagnostics({ runtime }: { runtime: RuntimeInfo }) {
  const { rpc, toast, connection } = useApp();
  const [records, setRecords] = useState(runtime.protocolDiagnostics);
  const [clearing, setClearing] = useState(false);
  const revision = useRef(0);
  useEffect(() => {
    revision.current++;
    setRecords(runtime.protocolDiagnostics);
  }, [runtime.protocolDiagnostics]);

  if (!records?.length) return null;
  const offline = connection !== "online";
  const params = { runtime: runtime.kind };
  // The daemon coalesces repeated hits. Fetch current counts on demand.
  async function refresh(clear = false) {
    const ticket = ++revision.current;
    if (clear) setClearing(true);
    try {
      const latest = await rpc<ProtocolDriftRecord[]>(
        clear ? "runtime.clearProtocolDiagnostics" : "runtime.protocolDiagnostics", params);
      if (ticket === revision.current) setRecords(latest);
      return latest;
    } catch {
      // rpc surfaces the error. Keep the previous snapshot available.
      return undefined;
    } finally {
      if (clear) setClearing(false);
    }
  }
  return (
    <details className="runtime-drift" onToggle={(event) => {
      if (event.currentTarget.open && !offline) void refresh();
    }}>
      <summary>{t("检测到 {0} 项未适配协议字段", records.length)}</summary>
      <ul>
        {records.map((record) => (
          <li key={record.category + record.symbol}>
            <code>{record.symbol}</code>
            <span>{categoryLabel(record.category)} · {t("{0} 次", record.count)} · {record.runtimeVersion || t("版本未知")}</span>
          </li>
        ))}
      </ul>
      <div>
        <button type="button" className="ghost-button" disabled={clearing} onClick={async () => {
          const latest = offline ? records : await refresh();
          if (latest) await copyTextWithFeedback(JSON.stringify({ runtime: runtime.kind, protocolDiagnostics: latest }, null, 2), toast);
        }}>{t("复制 JSON 诊断报告")}</button>
        <button type="button" className="ghost-button" disabled={offline || clearing}
          onClick={() => void refresh(true)}>{t("清除本次记录")}</button>
      </div>
    </details>
  );
}
