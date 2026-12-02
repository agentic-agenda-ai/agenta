import { useEffect, useRef } from "react";
import type { Delivery } from "../protocol";
import { t } from "./i18n";

export type DesktopNotification = {
  id: string;
  sessionId: string;
  title: string;
};

type Rpc = <T>(method: string, params?: unknown) => Promise<T>;

/** How often the renderer asks whether held notifications are released. */
const DRAIN_INTERVAL_MS = 20_000;

/**
 * Desktop notifications go through the daemon's outbox so quiet hours and the
 * record of what was shown live in one place. The renderer only decides *what*
 * deserves a notification; the daemon decides *when*.
 */
export function useDesktopNotifications(approvals: DesktopNotification[], rpc: Rpc) {
  const enqueued = useRef(new Set<string>());
  // `rpc` is rebuilt whenever the toast helper changes, which would restart the
  // drain timer on every render and starve it. Keep the latest one in a ref.
  const rpcRef = useRef(rpc);
  rpcRef.current = rpc;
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
      }).catch(() => {
        // A failed enqueue only loses a popup; the badge still shows it.
        enqueued.current.delete(approval.id);
      });
    }
    // `approvalKey` is the stable identity of the list; the array itself is
    // rebuilt on every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [approvalKey]);

  useEffect(() => {
    let stopped = false;
    const drain = async () => {
      let due: Delivery[];
      try {
        due = await rpcRef.current<Delivery[]>("delivery.due", {});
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
      window.agenta?.notify?.({
        title,
        body: text,
        target: { view: "needs_me", ...(sessionId ? { sessionId } : {}) },
      });
      // At-most-once: the row is marked shown even when the app was focused
      // and Electron skipped the popup, because the badge already covers it.
      await rpcRef.current("delivery.ack", {
        ids: due.map((delivery) => delivery.id),
      }).catch(() => {});
    };
    void drain();
    const timer = setInterval(() => void drain(), DRAIN_INTERVAL_MS);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, []);
}
