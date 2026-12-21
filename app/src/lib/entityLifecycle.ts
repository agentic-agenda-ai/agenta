import type { Agent, Group, Session } from "../protocol";
import { t } from "./i18n";

/** Configuration entities (Agent / Group) can be archived without losing history. */
export function isArchived(item: { archived?: boolean | null } | null | undefined): boolean {
  return item?.archived === true;
}

export function activeAgents(agents: readonly Agent[]): Agent[] {
  return agents.filter((agent) => !isArchived(agent));
}

export function activeGroups(groups: readonly Group[]): Group[] {
  return groups.filter((group) => !isArchived(group));
}

export function archivedLabel(name: string, archived: boolean): string {
  return archived ? t("{0}（已归档）", name) : name;
}

function snapshotText(value: string | null | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

export type SessionAgentState = {
  agent?: Agent;
  id: string;
  /** Raw name without a status suffix (Agent name, snapshot, or fallback label). */
  name: string;
  /** Display label including the archived/deleted marker when needed. */
  label: string;
  color?: string;
  missing: boolean;
  archived: boolean;
  needsReplacement: boolean;
  selectable: boolean;
};

export function sessionAgentState(session: Session, agents: readonly Agent[]): SessionAgentState {
  const agent = agents.find((entry) => entry.id === session.agentId);
  const snapshot = snapshotText(session.agentNameSnapshot);
  const missing = !agent;
  const archived = Boolean(agent && isArchived(agent));
  const name = agent?.name ?? snapshot ?? t("已删除的 Agent");
  const label = agent
    ? archivedLabel(agent.name, archived)
    : snapshot
      ? t("{0}（已删除）", snapshot)
      : t("已删除的 Agent");
  const color = agent?.color ?? snapshotText(session.agentColorSnapshot);
  return {
    agent,
    id: session.agentId,
    name,
    label,
    color,
    missing,
    archived,
    needsReplacement: missing || archived,
    selectable: Boolean(agent && !archived),
  };
}

export function sessionAgentName(session: Session, agents: readonly Agent[]): string {
  return sessionAgentState(session, agents).label;
}

export function sessionAgentColor(session: Session, agents: readonly Agent[]): string | undefined {
  return sessionAgentState(session, agents).color;
}

export type SessionGroupState = {
  group?: Group;
  id?: string;
  name?: string;
  label?: string;
  missing: boolean;
  archived: boolean;
  needsReplacement: boolean;
};

export function sessionGroupState(session: Session, groups: readonly Group[]): SessionGroupState {
  const id = session.groupId ?? undefined;
  if (!id) {
    return { id: undefined, name: undefined, label: undefined, missing: false, archived: false, needsReplacement: false };
  }
  const group = groups.find((entry) => entry.id === id);
  const snapshot = snapshotText(session.groupNameSnapshot);
  const missing = !group;
  const archived = Boolean(group && isArchived(group));
  const name = group?.name ?? snapshot;
  const label = group
    ? archivedLabel(group.name, archived)
    : snapshot
      ? t("{0}（已删除）", snapshot)
      : t("已删除的小组");
  return { group, id, name, label, missing, archived, needsReplacement: missing || archived };
}

export function sessionGroupName(session: Session, groups: readonly Group[]): string | undefined {
  return sessionGroupState(session, groups).label;
}

export function agentNameForId(
  agentId: string | null | undefined,
  agents: readonly Agent[],
  snapshot?: string | null,
): string | undefined {
  if (!agentId) return undefined;
  const agent = agents.find((entry) => entry.id === agentId);
  if (agent) return archivedLabel(agent.name, isArchived(agent));
  const name = snapshotText(snapshot);
  return name ? t("{0}（已删除）", name) : t("已删除的 Agent");
}

export function groupNameForId(
  groupId: string | null | undefined,
  groups: readonly Group[],
  snapshot?: string | null,
): string | undefined {
  if (!groupId) return undefined;
  const group = groups.find((entry) => entry.id === groupId);
  if (group) return archivedLabel(group.name, isArchived(group));
  const name = snapshotText(snapshot);
  return name ? t("{0}（已删除）", name) : t("已删除的小组");
}

export function agentOptionLabel(agent: Agent): string {
  return archivedLabel(agent.name, isArchived(agent));
}

export function groupOptionLabel(group: Group): string {
  return archivedLabel(group.name, isArchived(group));
}

/** Latest non-empty display snapshot recorded on sessions for an Agent that may be gone. */
export function latestSessionAgentSnapshot(
  agentId: string,
  sessions: readonly Session[],
): { name?: string; color?: string } {
  let name: string | undefined;
  let color: string | undefined;
  let latest = -Infinity;
  for (const session of sessions) {
    if (session.agentId !== agentId) continue;
    const nextName = snapshotText(session.agentNameSnapshot);
    const nextColor = snapshotText(session.agentColorSnapshot);
    if (!nextName && !nextColor) continue;
    const at = Date.parse(session.updatedAt || session.lastEventAt || session.createdAt || "");
    const time = Number.isFinite(at) ? at : -Infinity;
    if (time < latest) continue;
    latest = time;
    name = nextName ?? name;
    color = nextColor ?? color;
  }
  return { name, color };
}

export function latestSessionGroupSnapshot(
  groupId: string,
  sessions: readonly Session[],
): string | undefined {
  let name: string | undefined;
  let latest = -Infinity;
  for (const session of sessions) {
    if (session.groupId !== groupId) continue;
    const nextName = snapshotText(session.groupNameSnapshot);
    if (!nextName) continue;
    const at = Date.parse(session.updatedAt || session.lastEventAt || session.createdAt || "");
    const time = Number.isFinite(at) ? at : -Infinity;
    if (time < latest) continue;
    latest = time;
    name = nextName;
  }
  return name;
}

export function sessionAgentReplacementNotice(
  session: Session,
  agents: readonly Agent[],
): string | undefined {
  const state = sessionAgentState(session, agents);
  if (!state.needsReplacement) return undefined;
  return state.missing
    ? t("原 Agent 已移除，选择其他 Agent 可继续此对话")
    : t("原 Agent「{0}」已归档，选择其他 Agent 可继续此对话", state.name);
}

/** Same contract as ConversationComposer's Agent switch: hand the conversation to a real, active Agent. */
export function configureAgentTargetParams(
  session: Pick<Session, "id">,
  agent: Pick<Agent, "id" | "runtime" | "model">,
) {
  return {
    sessionId: session.id,
    agentId: agent.id,
    runtime: agent.runtime,
    model: agent.model,
  };
}
