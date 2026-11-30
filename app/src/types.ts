export type View =
  | { kind: "needs_me" }
  | { kind: "inbox" }
  | { kind: "today" }
  | { kind: "all" }
  | { kind: "sessions" }
  | { kind: "agents" }
  | { kind: "groups" }
  | { kind: "settings" }
  | { kind: "domain"; value: string }
  | { kind: "workspace"; value: string }
  | { kind: "group"; value: string };

export type Layout = "list" | "quadrant" | "board";

export function viewKey(view: View): string {
  return view.kind === "domain" || view.kind === "workspace" || view.kind === "group"
    ? `${view.kind}:${view.value}`
    : view.kind;
}
