import type { CSSProperties } from "react";
import { FolderCheck, FolderPlus, MessageSquare, Plus, SquareDashed, UserPlus, Users } from "lucide-react";
import { initials } from "../lib/format";

const WORKSPACE_HUES = [212, 272, 336, 36, 152, 194, 244, 14] as const;

function workspaceMonogram(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) return "?";
  const parts = trimmed.split(/[\s_/-]+/).filter(Boolean);
  if (parts.length >= 2) {
    const first = Array.from(parts[0])[0] ?? "";
    const second = Array.from(parts[1])[0] ?? "";
    return `${first}${second}`.toUpperCase();
  }
  const chars = Array.from(trimmed);
  if (chars.length >= 2 && /[A-Za-z0-9]/.test(chars[0]) && /[A-Za-z0-9]/.test(chars[1])) {
    return `${chars[0]}${chars[1]}`.toUpperCase();
  }
  return chars[0].toUpperCase();
}

function workspaceHue(name: string): number {
  let hash = 0;
  for (let index = 0; index < name.length; index += 1) {
    hash = (hash * 31 + name.charCodeAt(index)) >>> 0;
  }
  return WORKSPACE_HUES[hash % WORKSPACE_HUES.length];
}

export function AddDirectoryIcon() {
  return <FolderPlus size={14} strokeWidth={1.85} aria-hidden="true" />;
}

export function AddItemIcon() {
  return <Plus size={14} strokeWidth={2} aria-hidden="true" />;
}

export function AddAgentIcon() {
  return <UserPlus size={14} strokeWidth={1.85} aria-hidden="true" />;
}

export function AddGroupIcon() {
  return <Users size={14} strokeWidth={1.85} aria-hidden="true" />;
}

export function UnsetIcon() {
  return <SquareDashed size={14} strokeWidth={1.8} aria-hidden="true" />;
}

export function AllItemsIcon() {
  return <FolderCheck size={14} strokeWidth={1.8} aria-hidden="true" />;
}

export function ChatOnlyIcon() {
  return <MessageSquare size={14} strokeWidth={1.8} aria-hidden="true" />;
}

export function WorkspaceBadge({ name }: { name: string }) {
  const monogram = workspaceMonogram(name);
  const style = { "--badge-hue": `${workspaceHue(name)}` } as CSSProperties;
  return (
    <span
      className="choice-badge choice-badge-workspace"
      data-badge={monogram}
      style={style}
      aria-hidden="true"
    />
  );
}

export function AgentBadge({ name, color }: { name: string; color?: string }) {
  return (
    <span
      className="choice-badge choice-badge-agent"
      data-badge={initials(name)}
      style={{ background: color || "#0a84ff" }}
      aria-hidden="true"
    />
  );
}

export function GroupBadge({ emoji }: { emoji?: string }) {
  return (
    <span
      className="choice-badge choice-badge-group"
      data-badge={emoji?.trim() || "👥"}
      aria-hidden="true"
    />
  );
}
