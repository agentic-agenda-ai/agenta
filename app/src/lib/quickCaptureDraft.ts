type CaptureDraft = {
  text: string;
  doneWhen: string | null;
  dueDate: string | null;
  plannedStart: string;
  workspaceChoice: string | null;
  groupChoice: string | null;
  unconfirmed: boolean;
};

type Operation = "submit" | "workspace";
type Snapshot = { draft: CaptureDraft; operation: Operation | null };
type DraftStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

export function createCaptureDraftStore(
  key: string,
  workspaceId: string,
  groupId?: string,
  storage?: DraftStorage,
) {
  const initial: CaptureDraft = {
    text: "", doneWhen: null, dueDate: null, plannedStart: "", workspaceChoice: workspaceId || null,
    groupChoice: groupId ?? null, unconfirmed: false,
  };
  let snapshot: Snapshot = { draft: initial, operation: null };
  try {
    const saved = JSON.parse(storage?.getItem(key) ?? "null") as Partial<CaptureDraft> | null;
    if (typeof saved?.text === "string") {
      snapshot = {
        operation: null,
        draft: {
          text: saved.text,
          doneWhen: typeof saved.doneWhen === "string" ? saved.doneWhen : null,
          dueDate: typeof saved.dueDate === "string" ? saved.dueDate : null,
          plannedStart: typeof saved.plannedStart === "string" ? saved.plannedStart : "",
          workspaceChoice: typeof saved.workspaceChoice === "string" ? saved.workspaceChoice : initial.workspaceChoice,
          groupChoice: typeof saved.groupChoice === "string" ? saved.groupChoice : initial.groupChoice,
          unconfirmed: saved.unconfirmed === true,
        },
      };
    }
  } catch {
    // Keep capture usable with unavailable or corrupt session storage.
  }

  const listeners = new Set<() => void>();
  function publish(draft: CaptureDraft, operation = snapshot.operation) {
    if (draft !== snapshot.draft) {
      try {
        if (draft === initial) storage?.removeItem(key);
        else storage?.setItem(key, JSON.stringify(draft));
      } catch {
        // The draft is still available in this renderer.
      }
    }
    snapshot = { draft, operation };
    listeners.forEach((listener) => listener());
  }

  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    getSnapshot: () => snapshot,
    edit: (patch: Partial<CaptureDraft>) => publish({ ...snapshot.draft, ...patch }),
    clear: () => publish(initial),
    acquire(operation: Operation) {
      const { draft } = snapshot;
      if (snapshot.operation || (operation === "submit" && draft.unconfirmed)) return false;
      // A renderer reload during the request also loses its reply.
      publish(operation === "submit" ? { ...draft, unconfirmed: true } : draft, operation);
      return true;
    },
    release: () => publish(snapshot.draft, null),
  };
}

// A modal can reopen while its previous request is still running.
const stores = new Map<string, ReturnType<typeof createCaptureDraftStore>>();

export function captureDraftStore(mode: "todo" | "capture" | "standalone", workspaceId: string, groupId?: string) {
  const key = `agenta.capture-draft.${JSON.stringify([mode, workspaceId, groupId])}`;
  let store = stores.get(key);
  if (!store) {
    let storage: Storage | undefined;
    try {
      storage = window.sessionStorage;
    } catch {
      // Fall back to this renderer.
    }
    store = createCaptureDraftStore(key, workspaceId, groupId, storage);
    stores.set(key, store);
  }
  return store;
}
