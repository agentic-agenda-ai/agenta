import { t } from "./lib/i18n";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import type {
  Agent,
  Bootstrap,
  Group,
  InboxItem,
  ServerEvent,
  Session,
  SessionEvent,
  SessionEventsResult,
  Todo,
  Workspace,
} from "./protocol";
import { RpcClient, type ConnectionStatus } from "./lib/rpc";
import { latestWorkRecord, mergeWorkSnapshot } from "./lib/workSnapshot";

export type ToastLevel = "info" | "success" | "warning" | "error";

export type Toast = {
  id: number;
  message: string;
  level: ToastLevel;
};

type AppContextValue = {
  bootstrap: Bootstrap | null;
  loading: boolean;
  error: string | null;
  connection: ConnectionStatus;
  toasts: Toast[];
  eventsBySession: Record<string, SessionEvent[]>;
  rpc: <T>(method: string, params?: unknown) => Promise<T>;
  onEvent: (listener: (event: ServerEvent) => void) => () => void;
  refresh: () => Promise<void>;
  loadEvents: (sessionId: string) => Promise<void>;
  toast: (message: string, level?: ToastLevel) => void;
  dismissToast: (id: number) => void;
};

const AppContext = createContext<AppContextValue | null>(null);

function upsert<T extends { id: string }>(
  list: T[],
  item: T,
  pick: (current: T, incoming: T) => T = (_, incoming) => incoming,
): T[] {
  const index = list.findIndex((entry) => entry.id === item.id);
  if (index === -1) return [item, ...list];
  const entry = pick(list[index], item);
  if (entry === list[index]) return list;
  const next = list.slice();
  next[index] = entry;
  return next;
}

function mergeEvents(existing: SessionEvent[], incoming: SessionEvent[]): SessionEvent[] {
  const bySeq = new Map<number, SessionEvent>();
  for (const event of existing) bySeq.set(event.seq, event);
  for (const event of incoming) bySeq.set(event.seq, event);
  return Array.from(bySeq.values()).sort((a, b) => a.seq - b.seq);
}

export function AppProvider({ children }: { children: ReactNode }) {
  const [bootstrap, setBootstrap] = useState<Bootstrap | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [connection, setConnection] = useState<ConnectionStatus>("connecting");
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [eventsBySession, setEventsBySession] = useState<Record<string, SessionEvent[]>>({});
  const clientRef = useRef<RpcClient | null>(null);
  const eventsRef = useRef<Record<string, SessionEvent[]>>({});
  const wasOffline = useRef(false);
  const toastId = useRef(1);
  eventsRef.current = eventsBySession;

  const dismissToast = useCallback((id: number) => {
    setToasts((current) => current.filter((toast) => toast.id !== id));
  }, []);

  const toast = useCallback(
    (message: string, level: ToastLevel = "info") => {
      const id = toastId.current++;
      setToasts((current) => [...current.slice(-4), { id, message, level }]);
      window.setTimeout(() => {
        setToasts((current) => current.filter((entry) => entry.id !== id));
      }, level === "error" ? 7000 : 4200);
    },
    [],
  );

  const refresh = useCallback(async () => {
    const client = clientRef.current;
    if (!client) return;
    try {
      const data = await client.rpc<Bootstrap>("app.bootstrap", {});
      setBootstrap((current) => mergeWorkSnapshot(current, data));
      setError(null);
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      setError(message);
      throw cause;
    }
  }, []);

  const rpc = useCallback(
    async <T,>(method: string, params?: unknown): Promise<T> => {
      const client = clientRef.current;
      if (!client) throw new Error(t("agentad 客户端尚未初始化"));
      try {
        return await client.rpc<T>(method, params);
      } catch (cause) {
        const message = cause instanceof Error ? cause.message : String(cause);
        toast(message, "error");
        throw cause;
      }
    },
    [toast],
  );

  const onEvent = useCallback((listener: (event: ServerEvent) => void) => {
    return clientRef.current?.onEvent(listener) ?? (() => {});
  }, []);

  const resync = useCallback(async () => {
    const data = await rpc<Bootstrap>("app.bootstrap", {});
    setBootstrap((current) => mergeWorkSnapshot(current, data));
    await Promise.all(
      Object.keys(eventsRef.current).map(async (sessionId) => {
        const last = eventsRef.current[sessionId]?.at(-1)?.seq ?? 0;
        const result = await rpc<SessionEventsResult>("session.events", {
          sessionId,
          afterSeq: last,
        });
        setEventsBySession((current) => ({
          ...current,
          [sessionId]: mergeEvents(current[sessionId] ?? [], result.events),
        }));
        setBootstrap((current) =>
          current
            ? { ...current, sessions: upsert(current.sessions, result.session, latestWorkRecord) }
            : current,
        );
      }),
    );
  }, [rpc]);

  const loadEvents = useCallback(
    async (sessionId: string) => {
      const result = await rpc<SessionEventsResult>("session.events", {
        sessionId,
        afterSeq: 0,
      });
      setEventsBySession((current) => ({
        ...current,
        [sessionId]: mergeEvents(current[sessionId] ?? [], result.events),
      }));
      setBootstrap((current) =>
        current
          ? { ...current, sessions: upsert(current.sessions, result.session, latestWorkRecord) }
          : current,
      );
    },
    [rpc],
  );

  useEffect(() => {
    if (connection === "offline") {
      wasOffline.current = true;
      return;
    }
    if (connection !== "online" || !wasOffline.current) return;
    wasOffline.current = false;
    void resync().catch(() => {
      // rpc already surfaced the error; the next reconnect retries.
    });
  }, [connection, resync]);

  useEffect(() => {
    const client = new RpcClient();
    clientRef.current = client;
    const offStatus = client.onStatus(setConnection);
    const offEvent = client.onEvent((event: ServerEvent) => {
      switch (event.type) {
        case "bootstrap":
          setBootstrap((current) => mergeWorkSnapshot(current, event.bootstrap));
          break;
        case "todoUpserted":
          setBootstrap((current) =>
            current
              ? { ...current, todos: upsert(current.todos, event.todo, latestWorkRecord) }
              : current,
          );
          break;
        case "todoRemoved":
          setBootstrap((current) =>
            current
              ? { ...current, todos: current.todos.filter((todo) => todo.id !== event.id) }
              : current,
          );
          break;
        case "sessionUpserted":
          setBootstrap((current) =>
            current
              ? { ...current, sessions: upsert(current.sessions, event.session, latestWorkRecord) }
              : current,
          );
          break;
        case "sessionEvent": {
          const incoming = event.event;
          setEventsBySession((current) => {
            const list = current[incoming.sessionId] ?? [];
            const last = list[list.length - 1];
            if (!last || incoming.seq > last.seq) {
              return { ...current, [incoming.sessionId]: [...list, incoming] };
            }
            if (list.some((entry) => entry.seq === incoming.seq)) return current;
            return {
              ...current,
              [incoming.sessionId]: [...list, incoming].sort((a, b) => a.seq - b.seq),
            };
          });
          break;
        }
        case "inboxUpserted":
          setBootstrap((current) =>
            current ? { ...current, inbox: upsert(current.inbox, event.item) } : current,
          );
          break;
        case "agentUpserted":
          setBootstrap((current) =>
            current ? { ...current, agents: upsert(current.agents, event.agent) } : current,
          );
          break;
        case "groupUpserted":
          setBootstrap((current) =>
            current ? { ...current, groups: upsert(current.groups, event.group) } : current,
          );
          break;
        case "workspaceUpserted":
          setBootstrap((current) =>
            current
              ? { ...current, workspaces: upsert(current.workspaces, event.workspace) }
              : current,
          );
          break;
        case "runtimes":
          setBootstrap((current) =>
            current ? { ...current, runtimes: event.runtimes } : current,
          );
          break;
        case "sources":
          setBootstrap((current) =>
            current ? { ...current, sources: event.sources } : current,
          );
          break;
        case "settingsUpdated":
          setBootstrap((current) =>
            current ? { ...current, settings: event.settings } : current,
          );
          break;
        case "toast":
          toast(event.message, event.level as ToastLevel);
          if (event.message.includes("事件积压")) {
            void resync().catch(() => undefined);
          }
          break;
        default:
          break;
      }
    });

    let cancelled = false;
    client
      .start()
      .then(async () => {
        await refresh();
        if (!cancelled) setLoading(false);
      })
      .catch((cause) => {
        if (cancelled) return;
        setLoading(false);
        setError(cause instanceof Error ? cause.message : String(cause));
      });

    return () => {
      cancelled = true;
      offStatus();
      offEvent();
      client.close();
      clientRef.current = null;
    };
  }, [refresh, resync, toast]);

  const value: AppContextValue = {
    bootstrap,
    loading,
    error,
    connection,
    toasts,
    eventsBySession,
    rpc,
    onEvent,
    refresh,
    loadEvents,
    toast,
    dismissToast,
  };

  return <AppContext.Provider value={value}>{children}</AppContext.Provider>;
}

export function useApp(): AppContextValue {
  const value = useContext(AppContext);
  if (!value) throw new Error("useApp must be used inside AppProvider");
  return value;
}

export type { Agent, Group, InboxItem, Session, Todo, Workspace };
