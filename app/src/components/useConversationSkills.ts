import { useEffect, useMemo, useState } from "react";
import type { Agent, ConversationSkill, ConversationSkillsParams, RuntimeKind, Session } from "../protocol";
import { useApp } from "../state";

type Result = { scope: string; skills: ConversationSkill[]; failed?: boolean };
const empty: ConversationSkill[] = [];

// Resolve against the actual agent, pinned account and workspace. Never show
// another agent's suggestions while a lookup is still in flight.
export function useConversationSkills({
  session, agent, runtime, todoId, groupId, workspaceId, enabled,
}: {
  session?: Session;
  agent?: Agent;
  runtime?: RuntimeKind;
  todoId?: string;
  groupId?: string;
  workspaceId?: string;
  enabled: boolean;
}) {
  const { rpc, connection, bootstrap } = useApp();
  const sessionId = session?.id;
  const agentId = session?.agentId ?? agent?.id;
  const group = bootstrap?.groups.find((item) => item.id === (session?.groupId ?? groupId));
  const scope = JSON.stringify([sessionId, agentId, agent?.updatedAt, (session ?? agent)?.codexAccountId,
    session?.runtime ?? runtime, session?.worktreePath, workspaceId, todoId, groupId, group?.updatedAt]);
  const [response, setResponse] = useState<Result>();
  const [revision, setRevision] = useState(0);
  const current = response?.scope === scope ? response : undefined;
  const online = connection === "online";
  const params = useMemo<ConversationSkillsParams | undefined>(() => agentId ? {
    sessionId, agentId, todoId, groupId, workspaceId, temporaryWorkspace: !workspaceId,
    runtimeOverride: sessionId ? undefined : runtime,
  } : undefined, [sessionId, agentId, todoId, groupId, workspaceId, runtime]);

  useEffect(() => {
    if (!enabled || !online || !params) return;
    let active = true;
    setResponse((prev) => prev?.failed ? undefined : prev);
    void rpc<ConversationSkill[]>("runtime.conversationSkills", params, { quiet: true }).then((skills) => {
      if (active) setResponse({ scope, skills });
    }).catch(() => {
      if (active) setResponse({ scope, skills: empty, failed: true });
    });
    return () => { active = false; };
  }, [enabled, online, params, rpc, scope, revision]);

  return {
    scope, params,
    skills: current?.skills ?? empty,
    loading: enabled && online && Boolean(agentId) && !current,
    failed: current?.failed,
    retry: () => setRevision((value) => value + 1),
  };
}
