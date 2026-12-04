import type { CaptureInboxParams, CreateSessionParams, CreateTodoParams, Session, Todo } from "../protocol";

type Keyed<T> = T & { requestId: string };

export type CaptureSubmission =
  | { method: "inbox.capture"; params: Keyed<CaptureInboxParams> }
  | { method: "session.create"; params: Keyed<CreateSessionParams> }
  | { method: "todo.create"; params: Keyed<CreateTodoParams>; start: boolean };

function submissionPayload(submission: CaptureSubmission) {
  return JSON.stringify({ ...submission, params: { ...submission.params, requestId: undefined } });
}

export async function submitCapture(
  submission: CaptureSubmission,
  rpc: <T>(method: string, params: unknown) => Promise<T>,
) {
  if (submission.method === "inbox.capture") {
    await rpc(submission.method, submission.params);
    return { kind: "inbox" } as const;
  }
  if (submission.method === "session.create") {
    const session = await rpc<Session>(submission.method, submission.params);
    return { kind: "chat", session } as const;
  }
  const todo = await rpc<Todo>(submission.method, submission.params);
  const session = submission.start
    ? await rpc<Session>("session.create", { todoId: todo.id, requestId: submission.params.requestId })
    : null;
  return { kind: "todo", todo, session } as const;
}

type CaptureDraft = {
  text: string;
  doneWhen: string | null;
  dueDate: string | null;
  plannedStart: string;
  workspaceChoice: string | null;
  groupChoice: string | null;
  unconfirmed: boolean;
  pending: CaptureSubmission | null;
  editingPending: boolean;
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
    groupChoice: groupId ?? null, unconfirmed: false, pending: null, editingPending: false,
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
          pending: typeof saved.pending?.params?.requestId === "string" && (
            saved.pending.method === "todo.create" || saved.pending.method === "session.create" ||
            saved.pending.method === "inbox.capture"
          ) ? saved.pending : null,
          editingPending: saved.editingPending === true,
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
    acquireWorkspace() {
      const { draft } = snapshot;
      if (snapshot.operation || draft.unconfirmed || (draft.pending && !draft.editingPending)) return false;
      publish(snapshot.draft, "workspace");
      return true;
    },
    beginSharedSubmission() {
      if (snapshot.operation || snapshot.draft.pending || snapshot.draft.unconfirmed) return false;
      publish(snapshot.draft, "submit");
      return true;
    },
    beginSubmission(submission?: CaptureSubmission) {
      const { draft } = snapshot;
      let pending = draft.pending ?? submission;
      if (snapshot.operation || draft.unconfirmed || !pending) return null;
      if (draft.editingPending && submission && submissionPayload(pending) !== submissionPayload(submission)) {
        pending = submission;
      }
      // Persist the resolved parameters before sending so a reload retries them verbatim.
      publish({ ...draft, pending, editingPending: false }, "submit");
      return pending;
    },
    release: () => publish(snapshot.draft, null),
  };
}

// A modal can reopen while its previous request is still running.
const stores = new Map<string, ReturnType<typeof createCaptureDraftStore>>();

export function captureDraftStore(
  mode: "todo" | "capture" | "standalone", workspaceId: string, groupId?: string, projectId?: string,
) {
  const scope = projectId ? [mode, "project", projectId] : [mode, workspaceId, groupId];
  const key = `agenta.capture-draft.${JSON.stringify(scope)}`;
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
