import type { TodoStatus } from "./protocol";

export type View = "inbox" | "needs_me" | "all" | "today" | "upcoming" | "archive" | "sessions" | "spaces" | "settings";
export type Layout = "list" | "quadrant" | "board";

export type TodoScope = { workspaceId: string; groupId: string };

export type TodoFilters = TodoScope & {
  status: TodoStatus | "";
  due: boolean;
  tag: string;
};

export type TodoShortcut = { kind: "workspace" | "group" | "project" | "agent"; id: string };
