import { useEffect, useRef, useState, type RefObject } from "react";
import type { Bootstrap, Delivery, MarkTodoCompletionReadParams, ServerEvent, Session, Todo } from "../protocol";
import { t } from "./i18n";
import { summarizeTodoTitle } from "./todos";

export type DesktopNotification = {
  id: string;
  sessionId: string;
  title: string;
};

type RpcOptions = { quiet?: boolean };
type Rpc = <T>(method: string, params?: unknown, options?: RpcOptions) => Promise<T>;

type CompletionOptions = {
  bootstrap: Bootstrap | null;
  onEvent: (listener: (event: ServerEvent) => void) => () => void;
};

/** How often the renderer asks whether held notifications are released. */
const DRAIN_INTERVAL_MS = 20_000;

const activeViews = new Map<string, Set<HTMLElement>>();

function isSessionActivelyViewed(sessionId: string): boolean {
  return [...activeViews.get(sessionId) ?? []].some((element) => element.getClientRects().length > 0);
}

function useMarkVisibleAsRead(
  stamp: string | undefined,
  view: RefObject<HTMLElement | null>,
  mark: () => Promise<unknown>,
) {
  const markRef = useRef(mark);
  markRef.current = mark;
  useEffect(() => {
    const element = view.current;
    if (!stamp || !element) return;
    let requested = false;
    const markIfVisible = () => {
      if (requested || document.hidden || !document.hasFocus() || !element.getClientRects().length) return;
      requested = true;
      void markRef.current().catch(() => { requested = false; });
    };
    markIfVisible();
    // At narrow widths the selected detail stays mounted behind the list.
    const observer = new ResizeObserver(markIfVisible);
    observer.observe(element);
    window.addEventListener("focus", markIfVisible);
    document.addEventListener("visibilitychange", markIfVisible);
    return () => {
      observer.disconnect();
      window.removeEventListener("focus", markIfVisible);
      document.removeEventListener("visibilitychange", markIfVisible);
    };
  }, [stamp, view]);
}

export function useAutoMarkSessionRead(
  session: Pick<Session, "id" | "unread" | "lastEventAt" | "updatedAt"> | undefined,
  active: boolean,
  rpc: Rpc,
  view: RefObject<HTMLElement | null>,
) {
  const sessionId = active ? session?.id : undefined;
  useEffect(() => {
    const element = view.current;
    if (!sessionId || !element) return;
    const views = activeViews.get(sessionId) ?? new Set<HTMLElement>();
    views.add(element);
    activeViews.set(sessionId, views);
    return () => {
      views.delete(element);
      if (!views.size) activeViews.delete(sessionId);
    };
  }, [sessionId, view]);

  useMarkVisibleAsRead(sessionId && session?.unread ? `${sessionId}:${session.lastEventAt ?? session.updatedAt}` : undefined,
    view, () => rpc("session.markRead", { sessionId }, { quiet: true }));
}

export function useAutoMarkTodoCompletionRead(
  todo: Todo,
  active: boolean,
  rpc: Rpc,
  view: RefObject<HTMLElement | null>,
) {
  const completedAt = active && todo.status === "done" && todo.completionUnread ? todo.completedAt : null;
  useMarkVisibleAsRead(completedAt ? `${todo.id}:${completedAt}` : undefined, view, () => {
    if (!completedAt) return Promise.resolve();
    return rpc("todo.markCompletionRead", { id: todo.id, completedAt } satisfies MarkTodoCompletionReadParams, { quiet: true });
  });
}

/**
 * Desktop notifications go through the daemon's outbox so quiet hours and the
 * record of what was shown live in one place. The renderer only decides *what*
 * deserves a notification; the daemon decides *when*.
 */
export function useDesktopNotifications(
  approvals: DesktopNotification[],
  rpc: Rpc,
  completion?: CompletionOptions,
) {
  const enqueued = useRef(new Set<string>());
  // `rpc` is rebuilt whenever the toast helper changes, which would restart the
  // drain timer on every render and starve it. Keep the latest one in a ref.
  const rpcRef = useRef(rpc);
  rpcRef.current = rpc;
  const drainRef = useRef<(() => Promise<void>) | undefined>(undefined);
  const bootstrapRef = useRef(completion?.bootstrap ?? null);
  bootstrapRef.current = completion?.bootstrap ?? null;
  const [reply, setReply] = useState<{ sessionId: string; label: string } | null>(null);
  useEffect(() => {
    if (!reply) return;
    const timer = window.setTimeout(() => setReply(null), 4200);
    return () => window.clearTimeout(timer);
  }, [reply]);
  const approvalKey = approvals.map((approval) => approval.id).join(",");

  useEffect(() => {
    for (const approval of approvals) {
      if (enqueued.current.has(approval.id)) continue;
      enqueued.current.add(approval.id);
      void rpcRef.current("delivery.enqueue", {
        destination: "desktop",
        kind: "approval",
        target: approval.sessionId,
        payload: {
          title: t("Agent 等待批准"),
          body: approval.title,
          sessionId: approval.sessionId,
          approvalId: approval.id,
        },
        idempotencyKey: `approval:${approval.id}`,
      }, { quiet: true })
        .then(() => drainRef.current?.())
        .catch(() => {
          // A failed enqueue only loses a popup; the badge still shows it.
          enqueued.current.delete(approval.id);
        });
    }
    // `approvalKey` is the stable identity of the list; the array itself is
    // rebuilt on every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [approvalKey]);

  const onEvent = completion?.onEvent;
  useEffect(() => {
    if (!onEvent) return;
    return onEvent((event) => {
      if (event.type !== "sessionEvent") return;
      const incoming = event.event;
      if (
        incoming.kind !== "turn_completed" ||
        (incoming.status !== "completed" && incoming.status !== "end_turn")
      ) {
        return;
      }
      const snapshot = bootstrapRef.current;
      const session = snapshot?.sessions.find((entry) => entry.id === incoming.sessionId);
      if (!session || session.status === "archived") return;
      const todo = session.todoId
        ? snapshot?.todos.find((entry) => entry.id === session.todoId)
        : undefined;
      if (session.todoId && !todo) return;
      const focused =
        !document.hidden && (typeof document.hasFocus !== "function" || document.hasFocus());
      if (focused && isSessionActivelyViewed(session.id)) return;
      const label = todo
        ? summarizeTodoTitle(todo.title)
        : session.title.trim() || t("未命名会话");
      if (!focused) {
        void rpcRef.current("delivery.enqueue", {
          destination: "desktop",
          kind: "turn_completed",
          target: session.id,
          payload: {
            kind: "turn_completed",
            title: t(todo ? "Todo 已有新回复" : "会话已有新回复"),
            body: label,
            sessionId: session.id,
          },
          idempotencyKey: `turn:${session.id}:${incoming.seq}`,
        }, { quiet: true })
          .then(() => drainRef.current?.())
          .catch(() => {});
      } else {
        setReply({ sessionId: session.id, label });
      }
    });
  }, [onEvent]);

  useEffect(() => {
    let stopped = false;
    const drain = async () => {
      let due: Delivery[];
      try {
        due = await rpcRef.current<Delivery[]>("delivery.due", {}, { quiet: true });
      } catch {
        return;
      }
      if (stopped || due.length === 0) return;
      const field = (delivery: Delivery, key: string) => {
        const payload = delivery.payload as Record<string, unknown> | null;
        const value = payload?.[key];
        return typeof value === "string" ? value : "";
      };
      const title =
        due.length === 1
          ? field(due[0], "title") || "Agenta"
          : t("Agenta · {0} 条通知", String(due.length));
      const text =
        due.length === 1
          ? field(due[0], "body")
          : due.slice(0, 3).map((delivery) => field(delivery, "body")).filter(Boolean).join("；");
      const sessionId = field(due[0], "sessionId");
      const firstKind = field(due[0], "kind") || due[0].kind;
      window.agenta?.notify?.({
        title,
        body: text,
        target: {
          view: firstKind === "turn_completed" ? "sessions" : "needs_me",
          ...(sessionId ? { sessionId } : {}),
        },
      });
      // At-most-once: the row is marked shown even when the app was focused
      // and Electron skipped the popup, because the badge already covers it.
      await rpcRef.current("delivery.ack", {
        ids: due.map((delivery) => delivery.id),
      }, { quiet: true }).catch(() => {});
    };
    drainRef.current = drain;
    void drain();
    const timer = setInterval(() => void drain(), DRAIN_INTERVAL_MS);
    return () => {
      stopped = true;
      if (drainRef.current === drain) drainRef.current = undefined;
      clearInterval(timer);
    };
  }, []);

  return { reply, dismissReply: () => setReply(null) };
}
