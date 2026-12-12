import { useEffect, useState } from "react";
import type { Agent, RuntimeKind, Session } from "../protocol";
import { useApp } from "../state";

type Skill = { name: string; description?: string };
type Result = { scope: string; skills: Skill[]; failed?: boolean };
const empty: Skill[] = [];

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

  useEffect(() => {
    if (!enabled || !online || !agentId) return;
    let active = true;
    setResponse((prev) => prev?.failed ? undefined : prev);
    void rpc<Skill[]>("runtime.conversationSkills", {
      sessionId, agentId, todoId, groupId, workspaceId, temporaryWorkspace: !workspaceId,
      runtimeOverride: sessionId ? undefined : runtime,
    }, { quiet: true }).then((skills) => {
      if (active) setResponse({ scope, skills });
    }).catch(() => {
      if (active) setResponse({ scope, skills: empty, failed: true });
    });
    return () => { active = false; };
  }, [enabled, online, agentId, sessionId, todoId, groupId, workspaceId, runtime, rpc, scope, revision]);

  return {
    skills: current?.skills ?? empty,
    loading: enabled && online && Boolean(agentId) && !current,
    failed: current?.failed,
    retry: () => setRevision((value) => value + 1),
  };
}
