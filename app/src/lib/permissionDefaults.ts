import type { Agent } from "../protocol";

// Existing installations keep the per-runtime fields until the user edits the default.
export function effectiveDefaultPermissionMode(agent: Agent): string | undefined {
  const selected = agent.defaultPermissionMode?.trim();
  if (selected) return selected;
  switch (agent.runtime) {
    case "antigravity": return agent.antigravityPermissionMode ?? undefined;
    case "dsh": return agent.dshPermissionMode ?? undefined;
    case "codex": return agent.approvalReviewer === "auto_review" ? "approve-for-me" : undefined;
    default: return undefined;
  }
}
