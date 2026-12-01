import type { TodoStatus } from "./protocol";

export type View = "inbox" | "needs_me" | "all" | "sessions" | "settings";
export type Layout = "list" | "quadrant" | "board";

export type TodoScope = { workspaceId: string; groupId: string };

export type TodoFilters = TodoScope & {
  status: TodoStatus | "";
  today: boolean;
  tag: string;
};

export type TodoShortcut = { kind: "workspace" | "group"; id: string };
