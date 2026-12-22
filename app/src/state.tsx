import type { RuntimeInfo } from "./protocol";
import { AssetEndpoint } from "./components/MarkdownImage";
import { t } from "./lib/i18n";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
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
  RuntimeKind,
  RuntimeUpdateState,
  Session,
  SessionEvent,
  SessionEventsResult,
  Todo,
  Workspace,
} from "./protocol";
import { RpcClient, type ConnectionStatus } from "./lib/rpc";
import { historyRequest, mergeEvents, readOlder, type HistoryTarget } from "./lib/historyPage";
import { hideTodos, latestWorkRecord, mergeWorkSnapshot } from "./lib/workSnapshot";
import { mergeCustomModels } from "./lib/model-favorites";
import { normalizeBootstrapCapabilities, normalizeRuntimeInfo } from "./lib/runtimeCapabilities";

export type ToastLevel = "info" | "success" | "warning" | "error";

export type Toast = {
  id: number;
  message: string;
  level: ToastLevel;
};

type RpcOptions = { quiet?: boolean };

type AppContextValue = {
  bootstrap: Bootstrap | null;
  loading: boolean;
  error: string | null;
  connection: ConnectionStatus;
  runtimeUpdates: Partial<Record<RuntimeKind, RuntimeUpdateState>>;
  toasts: Toast[];
  eventsBySession: Record<string, SessionEvent[]>;
  /** Bumps only for memory status-relevant events (not streaming session updates). */
  memorySyncRevision: number;
  rpc: <T>(method: string, params?: unknown, options?: RpcOptions) => Promise<T>;
  onEvent: (listener: (event: ServerEvent) => void) => () => void;
  refresh: (options?: { memorySync?: boolean }) => Promise<void>;
  historyStart: Record<string, number>;
  loadOlder: (sessionId: string, beforeSeq: number, target?: HistoryTarget) => Promise<void>;
  loadEvents: (sessionId: string, options?: RpcOptions & { catchUp?: boolean }) => Promise<void>;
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

type InboxOrRoutineEvent = Extract<
  ServerEvent,
  {
    type:
      | "inboxUpserted"
      | "routineUpserted"
      | "routineRemoved"
      | "memoryUpserted"
      | "memoryRemoved"
      | "pendingActionUpserted";
  }
>;

function applyInboxOrRoutineEvent(data: Bootstrap, event: InboxOrRoutineEvent): Bootstrap {
  switch (event.type) {
    case "inboxUpserted":
      return { ...data, inbox: upsert(data.inbox, event.item) };
    case "routineUpserted":
      return { ...data, routines: upsert(data.routines ?? [], event.routine) };
    case "routineRemoved":
      return { ...data, routines: (data.routines ?? []).filter((routine) => routine.id !== event.id) };
    case "memoryUpserted":
      return { ...data, memories: upsert(data.memories ?? [], event.memory) };
    case "memoryRemoved":
      return { ...data, memories: (data.memories ?? []).filter((memory) => memory.id !== event.id) };
    case "pendingActionUpserted":
      return { ...data, pendingActions: upsert(data.pendingActions ?? [], event.action) };
  }
}

export function AppProvider({ children }: { children: ReactNode }) {
  const [bootstrap, setBootstrap] = useState<Bootstrap | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [connection, setConnection] = useState<ConnectionStatus>("connecting");
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [eventsBySession, setEventsBySession] = useState<Record<string, SessionEvent[]>>({});
  const [memorySyncRevision, setMemorySyncRevision] = useState(0);
  const clientRef = useRef<RpcClient | null>(null);
  const eventsRef = useRef<Record<string, SessionEvent[]>>({});
  // A socket event can arrive before history has been loaded or across a reconnect gap.
  const [deleting, setDeleting] = useState<ReadonlySet<string>>(new Set());
  const visibleBootstrap = useMemo(() => bootstrap && hideTodos(bootstrap, deleting), [bootstrap, deleting]);
  const [historyStart, setHistoryStart] = useState<Record<string, number>>({});
  const olderLoads = useRef(new Map<string, Promise<void>>());
  const historyThrough = useRef(new Map<string, number>());
  const historyLoads = useRef(new Map<string, Promise<void>>());
  const wasOffline = useRef(false);
  const toastId = useRef(1);
  eventsRef.current = eventsBySession;

  const dismissToast = useCallback((id: number) => {
    setToasts((current) => current.filter((toast) => toast.id !== id));
  }, []);

  const bumpMemorySyncRevision = useCallback(
    () => setMemorySyncRevision((value) => value + 1),
    [],
  );

  const toast = useCallback(
    (message: string, level: ToastLevel = "info") => {
      const id = toastId.current++;
      setToasts((current) => {
        const visible = current.filter((entry) =>
          entry.level !== level || (level !== "success" && entry.message !== message));
        return [...visible.slice(-3), { id, message, level }];
      });
      window.setTimeout(() => {
        setToasts((current) => current.filter((entry) => entry.id !== id));
      }, level === "error" ? 7000 : 4200);
    },
    [],
  );

  const receiveSnapshot = useCallback(async (
    request: () => Promise<Bootstrap>,
    options?: { memorySync?: boolean },
  ) => {
    // Preserve socket mutations received during bootstrap, including conversations
    // created just before a late snapshot and deletions published as a new snapshot.
    const changes: InboxOrRoutineEvent[] = [];
    const removedTodos = new Set<string>();
    const removedSessions = new Set<string>();
    const sessionChanges: Session[] = [];
    let pushed: Bootstrap | undefined;
    const stop = clientRef.current?.onEvent((event) => {
      if (event.type === "bootstrap") {
        pushed = normalizeBootstrapCapabilities(event.bootstrap);
        changes.length = 0;
        sessionChanges.length = 0;
      } else if (event.type === "todoRemoved") {
        removedTodos.add(event.id);
      } else if (event.type === "sessionRemoved") {
        removedSessions.add(event.id);
      } else if (event.type === "sessionUpserted") {
        sessionChanges.push(event.session);
      } else if (
        event.type === "inboxUpserted" ||
        event.type === "routineUpserted" ||
        event.type === "routineRemoved" ||
        event.type === "memoryUpserted" ||
        event.type === "memoryRemoved" ||
        event.type === "pendingActionUpserted"
      ) {
        changes.push(event);
      }
    });
    try {
      const data = normalizeBootstrapCapabilities(await request());
      const base = pushed
        ? {
            ...data,
            sessions: pushed.sessions,
            router: pushed.router,
            inbox: pushed.inbox,
            routines: pushed.routines,
            memories: pushed.memories,
            pendingActions: pushed.pendingActions,
          }
        : data;
      const snapshot = hideTodos(changes.reduce(applyInboxOrRoutineEvent, base), removedTodos);
      snapshot.sessions = sessionChanges.reduce((sessions, session) => upsert(sessions, session, latestWorkRecord), snapshot.sessions);
      if (removedSessions.size) {
        snapshot.sessions = snapshot.sessions.filter((session) => !removedSessions.has(session.id));
      }
      setBootstrap((current) => mergeWorkSnapshot(current, snapshot));
      if (options?.memorySync) bumpMemorySyncRevision();
      return snapshot;
    } finally {
      stop?.();
    }
  }, [bumpMemorySyncRevision]);

  const refresh = useCallback(async (options?: { memorySync?: boolean }) => {
    const client = clientRef.current;
    if (!client) return;
    try {
      await receiveSnapshot(() => client.rpc<Bootstrap>("app.bootstrap", {}), options);
      setError(null);
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      setError(message);
      throw cause;
    }
  }, [receiveSnapshot]);

  const rpc = useCallback(
    async <T,>(method: string, params?: unknown, options?: RpcOptions): Promise<T> => {
      const client = clientRef.current;
      if (!client) throw new Error(t("Agenta 后台服务客户端正在初始化"));
      const id = method === "todo.delete" ? (params as { id?: string })?.id : undefined;
      if (id) setDeleting(current => new Set(current).add(id));
      try {
        const result = await client.rpc<T>(method, params);
        if (id) setBootstrap(current => current && hideTodos(current, new Set([id])));
        return result;
      } catch (cause) {
        const message = cause instanceof Error ? cause.message : String(cause);
        if (!options?.quiet) toast(t(message), "error");
        throw cause;
      } finally {
        if (id) setDeleting(current => {
          const next = new Set(current);
          next.delete(id);
          return next;
        });
      }
    },
    [toast],
  );

  const [runtimeUpdates, setRuntimeUpdates] = useState<AppContextValue["runtimeUpdates"]>({});
  const updateRevision = useRef<Partial<Record<RuntimeKind, number>>>({});
  useEffect(() => {
    if (connection !== "online") return;
    const revision = { ...updateRevision.current };
    let closed = false;
    void rpc<RuntimeUpdateState[]>("runtime.update.status", {}, { quiet: true }).then((jobs) => {
      if (closed || !Array.isArray(jobs)) return;
      const snapshot = Object.fromEntries(jobs.map((job) => [job.runtime, job]));
      // A streaming event can overtake the status reply on reconnect.
      const received = { ...updateRevision.current };
      setRuntimeUpdates((current) => {
        const merged = { ...snapshot };
        for (const kind of Object.keys(received) as RuntimeKind[]) {
          if (revision[kind] !== received[kind] && current[kind]) merged[kind] = current[kind];
        }
        return merged;
      });
    }).catch(() => { /* Older daemons have no update jobs. */ });
    return () => { closed = true; };
  }, [connection, rpc]);

  const onEvent = useCallback((listener: (event: ServerEvent) => void) => {
    return clientRef.current?.onEvent(listener) ?? (() => {});
  }, []);

  const loadEvents = useCallback(
    function load(sessionId: string, options?: RpcOptions & { catchUp?: boolean }): Promise<void> {
      const pending = historyLoads.current.get(sessionId);
      // An idle snapshot already in flight cannot cover the next turn.
      if (pending && options?.catchUp) {
        return pending.catch(() => {}).then(() => load(sessionId, { quiet: options.quiet }));
      }
      if (pending) return pending;
      const through = historyThrough.current.get(sessionId);
      const request = rpc<SessionEventsResult>("session.events", historyRequest(sessionId, through), options).then((result) => {
        if (historyLoads.current.get(sessionId) !== request) return;
        if (through === undefined) {
          setHistoryStart(current => ({ ...current, [sessionId]: result.events[0]?.seq ?? 1 }));
        }
        const last = result.events.at(-1)?.seq ?? through ?? 0;
        historyThrough.current.set(sessionId, Math.max(last, historyThrough.current.get(sessionId) ?? 0));
        setEventsBySession((current) => {
          if (current[sessionId] !== undefined && result.events.length === 0) return current;
          return {
            ...current,
            [sessionId]: mergeEvents(
              through === undefined ? (current[sessionId] ?? []).filter(e => e.seq > last) : current[sessionId] ?? [],
              result.pendingQuestions?.length ? [...result.pendingQuestions, ...result.events] : result.events,
            ),
          };
        });
        setBootstrap((current) =>
          current
            ? { ...current, sessions: upsert(current.sessions, result.session, latestWorkRecord) }
            : current,
        );
      }).finally(() => {
        if (historyLoads.current.get(sessionId) === request) historyLoads.current.delete(sessionId);
      });
      historyLoads.current.set(sessionId, request);
      return request;
    },
    [rpc],
  );

  const loadOlder = useCallback((sessionId: string, beforeSeq: number, target?: HistoryTarget) => {
    const pending = olderLoads.current.get(sessionId);
    if (pending) return pending;
    const request = readOlder(sessionId, beforeSeq, target, async params => {
      if (!historyThrough.current.has(sessionId)) return [];
      return (await rpc<SessionEventsResult>("session.events", params)).events;
    }, eventsRef.current[sessionId]).then(page => {
      if (olderLoads.current.get(sessionId) !== request) return;
      setEventsBySession(current => ({
        ...current, [sessionId]: mergeEvents(current[sessionId] ?? [], page.events),
      }));
      setHistoryStart(current => ({ ...current, [sessionId]: page.start }));
    }).finally(() => {
      if (olderLoads.current.get(sessionId) === request) olderLoads.current.delete(sessionId);
    });
    olderLoads.current.set(sessionId, request);
    return request;
  }, [rpc]);

  const resync = useCallback(async () => {
    // Unmounted conversations can miss memory changes during disconnection
    // or event backlog. Refresh their cached status on next use.
    const snapshot = await receiveSnapshot(
      () => rpc<Bootstrap>("app.bootstrap", {}, { quiet: true }),
      { memorySync: true },
    );
    setError(null);
    const sessionIds = new Set(snapshot.sessions.map((session) => session.id));
    const histories = new Set([...historyThrough.current.keys(), ...historyLoads.current.keys()]);
    const removed = [...new Set([...Object.keys(eventsRef.current), ...histories])]
      .filter((id) => !sessionIds.has(id));
    if (removed.length) {
      for (const id of removed) {
        historyThrough.current.delete(id);
        historyLoads.current.delete(id);
        olderLoads.current.delete(id);
      }
      setHistoryStart(current => {
        const active = { ...current };
        for (const id of removed) delete active[id];
        return active;
      });
      setEventsBySession((current) => {
        const active = { ...current };
        for (const id of removed) delete active[id];
        return active;
      });
    }
    await Promise.all([...histories].filter((id) => sessionIds.has(id)).map(async (id) => {
      // The in-flight snapshot may predate the events that triggered this resync.
      await historyLoads.current.get(id)?.catch(() => {});
      await loadEvents(id, { quiet: true });
    }));
  }, [receiveSnapshot, rpc, loadEvents]);

  useEffect(() => {
    if (connection === "offline") {
      wasOffline.current = true;
      return;
    }
    if (connection !== "online" || !wasOffline.current) return;
    wasOffline.current = false;
    let cancelled = false;
    let timer: number | undefined;
    // A websocket can open before the new daemon or tunnel can serve
    // history. Retry only the read-side catch-up, never a user's send RPC.
    const sync = async (attempt: number) => {
      try {
        await resync();
      } catch (error) {
        if (cancelled) return;
        if (attempt < 3) {
          timer = window.setTimeout(() => void sync(attempt + 1), 1000 * 2 ** attempt);
        } else {
          toast(error instanceof Error ? error.message : String(error), "error");
        }
      }
    };
    void sync(0);
    return () => { cancelled = true; window.clearTimeout(timer); };
  }, [connection, resync, toast]);

  useEffect(() => {
    if (connection !== "online") return;
    let pending = false;
    const onFocus = () => {
      if (pending) return;
      pending = true;
      void refresh({ memorySync: true }).catch(() => {}).finally(() => { pending = false; });
    };
    const onVisibility = () => {
      if (document.visibilityState === "visible") onFocus();
    };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [connection, refresh]);

  useEffect(() => {
    const client = new RpcClient();
    clientRef.current = client;
    const offStatus = client.onStatus(setConnection);
    const offEvent = client.onEvent((event: ServerEvent) => {
      switch (event.type) {
        case "bootstrap":
          setBootstrap((current) => mergeWorkSnapshot(current, normalizeBootstrapCapabilities(event.bootstrap)));
          bumpMemorySyncRevision();
          break;
        case "todoUpserted":
          setBootstrap((current) =>
            current
              ? { ...current, todos: upsert(current.todos, event.todo, latestWorkRecord) }
              : current,
          );
          break;
        case "todoRemoved":
          setBootstrap(current => current && hideTodos(current, new Set([event.id])));
          break;
        case "memoryUpserted":
        case "memoryRemoved":
          setBootstrap((current) => current && applyInboxOrRoutineEvent(current, event));
          bumpMemorySyncRevision();
          break;
        case "routineUpserted":
        case "routineRemoved":
        case "inboxUpserted":
        case "pendingActionUpserted":
          setBootstrap((current) => current && applyInboxOrRoutineEvent(current, event));
          break;
        case "sessionUpserted":
          setBootstrap((current) =>
            current
              ? { ...current, sessions: upsert(current.sessions, event.session, latestWorkRecord) }
              : current,
          );
          break;
        case "sessionRemoved": {
          const id = event.id;
          historyThrough.current.delete(id);
          historyLoads.current.delete(id);
          olderLoads.current.delete(id);
          setHistoryStart((current) => {
            if (!(id in current)) return current;
            const next = { ...current };
            delete next[id];
            return next;
          });
          setEventsBySession((current) => {
            if (!(id in current)) return current;
            const next = { ...current };
            delete next[id];
            return next;
          });
          setBootstrap((current) =>
            current && current.sessions.some((session) => session.id === id)
              ? { ...current, sessions: current.sessions.filter((session) => session.id !== id) }
              : current,
          );
          break;
        }
        case "sessionEvent": {
          const incoming = event.event;
          // Rewinds and handoffs clear the daemon's cursor before the next turn.
          // Ordinary session updates and output deltas must not refetch status.
          const data = incoming.data;
          if (incoming.kind === "notice" && data && typeof data === "object"
            && ("memoryContext" in data || "historyRewind" in data
              || "modelHandoff" in data || "memorySyncReset" in data)) {
            bumpMemorySyncRevision();
          }
          const through = historyThrough.current.get(incoming.sessionId);
          if (through !== undefined && incoming.seq === through + 1) {
            historyThrough.current.set(incoming.sessionId, incoming.seq);
          }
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
        case "agentUpserted":
          setBootstrap((current) =>
            current ? { ...current, agents: upsert(current.agents, event.agent) } : current,
          );
          bumpMemorySyncRevision();
          break;
        case "groupUpserted":
          setBootstrap((current) =>
            current ? { ...current, groups: upsert(current.groups, event.group) } : current,
          );
          bumpMemorySyncRevision();
          break;
        case "workspaceUpserted":
          setBootstrap((current) =>
            current
              ? { ...current, workspaces: upsert(current.workspaces, event.workspace) }
              : current,
          );
          break;
        case "runtimeUpdateUpdated":
          updateRevision.current[event.state.runtime] = (updateRevision.current[event.state.runtime] ?? 0) + 1;
          setRuntimeUpdates((current) => ({ ...current, [event.state.runtime]: event.state }));
          break;
        case "runtimes":
          setBootstrap((current) =>
            current ? { ...current, runtimes: event.runtimes.map(normalizeRuntimeInfo) } : current,
          );
          break;
        case "sources":
          setBootstrap((current) =>
            current ? { ...current, sources: event.sources } : current,
          );
          break;
        case "settingsUpdated":
          setBootstrap((current) => {
            if (!current) return current;
            // A targeted probe only refreshes one account. Retain every other
            // profile's native catalog while syncing the shared configuration.
            const settings = event.settings;
            const sync = (runtime: RuntimeInfo) => {
              const cfg = settings.runtimeConfig?.[runtime.kind];
              const prev = current.settings.runtimeConfig?.[runtime.kind];
              if (prev?.enabled === cfg?.enabled &&
                  JSON.stringify(prev?.customModels) === JSON.stringify(cfg?.customModels)) return runtime;
              return { ...runtime, enabled: cfg?.enabled !== false,
                models: mergeCustomModels(runtime.models, cfg?.customModels) };
            };
            return { ...current, settings, runtimes: current.runtimes.map(sync),
              codexAccounts: current.codexAccounts?.map((entry) => ({ ...entry, runtime: sync(entry.runtime) })) };
          });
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
  }, [bumpMemorySyncRevision, refresh, resync, toast]);

  const value: AppContextValue = {
    bootstrap: visibleBootstrap,
    historyStart,
    loadOlder,
    loading,
    error,
    connection,
    runtimeUpdates,
    toasts,
    eventsBySession,
    memorySyncRevision,
    rpc,
    onEvent,
    refresh,
    loadEvents,
    toast,
    dismissToast,
  };

  const port = clientRef.current?.assetPort;
  const token = visibleBootstrap?.assetToken;
  const endpoint = useMemo(() => port && token ? { port, token } : undefined, [port, token]);
  return <AppContext.Provider value={value}><AssetEndpoint.Provider value={endpoint}>
    {children}
  </AssetEndpoint.Provider></AppContext.Provider>;
}

export function useApp(): AppContextValue {
  const value = useContext(AppContext);
  if (!value) throw new Error("useApp must be used inside AppProvider");
  return value;
}

export type { Agent, Group, InboxItem, Session, Todo, Workspace };
