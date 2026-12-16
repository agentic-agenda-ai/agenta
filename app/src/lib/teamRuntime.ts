import type { Agent, RuntimeInfo, Session } from "../protocol";
import { runtimeLabel } from "./format";
import { t } from "./i18n";
import { formatModelTitle } from "./model-favorites";

// A live session may have switched models or providers since its Agent was configured.
export function executionLabel(
  source: Pick<Session | Agent, "runtime" | "model">,
  runtimes: readonly RuntimeInfo[] = [],
): string {
  const { runtime } = source;
  const label = runtime && Object.hasOwn(runtimeLabel, runtime)
    ? runtimeLabel[runtime] : runtime ? t("未知运行时") : t("运行时未上报");
  const id = source.model?.trim();
  if (!id) return [label, t("模型未上报")].join(" · ");
  const match = runtimes.find((item) => item.kind === runtime)?.models.find((item) => item.id === id);
  const { title, provider } = formatModelTitle(runtime, id, match?.name === id ? "" : match?.name ?? "");
  return [label, title, provider].filter(Boolean).join(" · ");
}

export function shortIdentity(id: string, peers: readonly string[]) {
  let length = 6;
  while (length < id.length && peers.some((peer) => peer !== id && peer.startsWith(id.slice(0, length)))) length++;
  return id.slice(0, length);
}

export function approvalLabel(session: Session) {
  const request = session.pendingApproval;
  if (request?.sessionId !== session.id) return t("待审批");
  switch (request.kind) {
    case "user_input": return t("待回答");
    case "command": return t("待命令审批");
    case "file_change": return t("待文件审批");
    case "elicitation": return t("待授权");
    case "other": return t("待工具授权");
  }
}
