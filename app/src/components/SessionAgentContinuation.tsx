import { useState } from "react";
import { t } from "../lib/i18n";
import { runtimeLabel } from "../lib/format";
import {
  activeAgents,
  configureAgentTargetParams,
  sessionAgentReplacementNotice,
  sessionAgentState,
} from "../lib/entityLifecycle";
import type { Session } from "../protocol";
import { useApp } from "../state";
import { AgentBadge } from "./choiceIcons";
import { ChoiceSelect } from "./ChoiceControls";
import "./session-agent-continuation.css";

export function SessionAgentContinuation({
  session,
  className,
  onSwitched,
}: {
  session: Session;
  className?: string;
  onSwitched?: (next: Session) => void | Promise<void>;
}) {
  const { bootstrap, connection, rpc, refresh, toast } = useApp();
  const [busy, setBusy] = useState(false);
  const agents = bootstrap?.agents ?? [];
  const state = sessionAgentState(session, agents);
  if (!state.needsReplacement) return null;
  const notice = sessionAgentReplacementNotice(session, agents);
  // Only real, active Agents are selectable. Historical labels never become options.
  const candidates = activeAgents(agents);
  const disabled = busy || connection !== "online" || candidates.length === 0;

  async function choose(agentId: string) {
    if (disabled || !agentId) return;
    const target = candidates.find((agent) => agent.id === agentId);
    if (!target) return;
    setBusy(true);
    try {
      const next = await rpc<Session>(
        "session.configureTarget",
        configureAgentTargetParams(session, target),
      );
      if (typeof next?.id === "string" && typeof next.updatedAt === "string") {
        await refresh().catch(() => {});
        toast(t("已切换 Agent 为「{0}」", target.name), "success");
        await onSwitched?.(next);
      }
    } catch {
      // The RPC client surfaces the error; keep the selector available for retry.
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className={className ? `session-agent-continuation ${className}` : "session-agent-continuation"}
      data-session-id={session.id}>
      <span className="session-agent-continuation-copy" role="status">{notice}</span>
      <ChoiceSelect<string>
        className="session-agent-continuation-select"
        aria-label={t("选择其他 Agent 继续")}
        value=""
        disabled={disabled}
        emptyLabel={t(candidates.length ? "选择其他 Agent 继续" : "没有可用的 Agent")}
        options={[
          {
            value: "",
            label: t(candidates.length ? "选择其他 Agent 继续" : "没有可用的 Agent"),
            disabled: true,
          },
          ...candidates.map((candidate) => ({
            value: candidate.id,
            label: candidate.name,
            detail: [candidate.title, runtimeLabel[candidate.runtime]].filter(Boolean).join(" · "),
            icon: <AgentBadge name={candidate.name} color={candidate.color} />,
          })),
        ]}
        onChange={(agentId) => void choose(agentId)}
      />
    </div>
  );
}
