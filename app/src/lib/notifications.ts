import { useEffect, useRef } from "react";
import type { Bootstrap, Delivery, ServerEvent, Session } from "../protocol";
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
  toast: (message: string, level?: "info" | "success" | "warning" | "error") => void;
};

/** How often the renderer asks whether held notifications are released. */
const DRAIN_INTERVAL_MS = 20_000;

const activeViewingCounts = new Map<string, number>();

export function retainViewingSession(sessionId: string): () => void {
  activeViewingCounts.set(sessionId, (activeViewingCounts.get(sessionId) ?? 0) + 1);
  return () => {
    const next = (activeViewingCounts.get(sessionId) ?? 1) - 1;
    if (next <= 0) activeViewingCounts.delete(sessionId);
    else activeViewingCounts.set(sessionId, next);
  };
}

export function isSessionActivelyViewed(sessionId: string): boolean {
  return (activeViewingCounts.get(sessionId) ?? 0) > 0;
}

export function useAutoMarkSessionRead(
  session: Pick<Session, "id" | "unread" | "lastEventAt" | "updatedAt"> | undefined,
  active: boolean,
  rpc: Rpc,
) {
  const rpcRef = useRef(rpc);
  rpcRef.current = rpc;
  const lastMarked = useRef<string>(undefined);
  const sessionId = session?.id;
  const unread = Boolean(session?.unread);
  const stamp = session ? `${session.id}:${session.lastEventAt ?? session.updatedAt}` : undefined;

  useEffect(() => {
    if (!active || !sessionId) return;
    return retainViewingSession(sessionId);
  }, [active, sessionId]);

  useEffect(() => {
    if (!active || !sessionId || !unread || !stamp) return;
    const markIfVisible = () => {
      if (document.hidden || (typeof document.hasFocus === "function" && !document.hasFocus())) return;
      if (lastMarked.current === stamp) return;
      lastMarked.current = stamp;
      void rpcRef.current("session.markRead", { sessionId }, { quiet: true }).catch(() => {
        if (lastMarked.current === stamp) lastMarked.current = undefined;
      });
    };
    markIfVisible();
    window.addEventListener("focus", markIfVisible);
    document.addEventListener("visibilitychange", markIfVisible);
    return () => {
      window.removeEventListener("focus", markIfVisible);
      document.removeEventListener("visibilitychange", markIfVisible);
    };
  }, [active, sessionId, stamp, unread]);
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
  const toastRef = useRef(completion?.toast);
  toastRef.current = completion?.toast;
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
        toastRef.current?.(
          t(todo ? "「{0}」已有新回复" : "会话「{0}」已有新回复", label),
          "info",
        );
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
}
