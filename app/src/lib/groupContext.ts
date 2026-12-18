import type { Agent, Group, GroupPermissions, Membership } from "../protocol";

// Keep the literal prompt in sync with build_group_context_section in rpc.rs,
// including membership order and raw provider/model IDs, even in the English UI.
export function groupContextPreview(group: Group, memberships: Membership[], agents: Agent[]) {
  const byId = new Map(agents.map(agent => [agent.id, agent]));
  const roster = memberships.filter(m => m.groupId === group.id);
  const leadDuty = roster.find(m => m.agentId === group.leadAgentId)?.duty?.trim();
  const rules = group.rules.map(rule => rule.trim()).filter(Boolean);
  const members = roster.flatMap(m => {
    const agent = byId.get(m.agentId);
    if (!agent || m.agentId === group.leadAgentId) return [];
    const duty = m.duty?.trim();
    const label = duty ? `${agent.name}（${duty}）` : agent.name;
    return [`- ${label} · agentId=${agent.id} · runtime=${agent.runtime} · model=${agent.model}`];
  });
  return [
    `所在小组：${group.name}（身份：组长）`,
    ...(leadDuty ? [`你的职责：${leadDuty}`] : []),
    ...(rules.length ? ["小组规则：", ...rules.map(rule => `- ${rule}`)] : []),
    ...(members.length ? ["可委派的小组成员及默认配置：", ...members] : []),
  ].join("\n");
}

export function groupPermissionSummary(agent: Agent, group: Group): GroupPermissions {
  return {
    canWrite: agent.permissions.canWrite && group.permissions.canWrite,
    canRunCommands: agent.permissions.canRunCommands && group.permissions.canRunCommands,
    canNetwork: agent.permissions.canNetwork && group.permissions.canNetwork,
  };
}
