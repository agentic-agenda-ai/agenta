import type { CaptureInboxParams, CreateSessionParams, CreateTodoParams, Priority, Quadrant, Session, SessionCheckoutMode, Todo } from "../protocol";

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
  onTodoSaved?: () => void,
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
  if (!todo?.id) throw new Error("Missing Todo ID");
  onTodoSaved?.();
  const session = submission.start
    ? await rpc<Session>("session.create", { todoId: todo.id, requestId: submission.params.requestId })
    : null;
  return { kind: "todo", todo, session } as const;
}

export type SharedCaptureTarget = {
  spaceId: string;
  projectId: string;
  spaceName: string;
  projectName: string;
};

function savedSharedTarget(value?: SharedCaptureTarget | null): SharedCaptureTarget | null {
  return value && typeof value.spaceId === "string" && typeof value.projectId === "string" &&
    typeof value.spaceName === "string" && typeof value.projectName === "string" ? value : null;
}

// The desktop RPC client only exposes an Error message. These server replies
// reject shared creation before the operation can write a Todo.
export function sharedCaptureRejection(error: unknown): string | null {
  if (!(error instanceof Error)) return null;
  return [
    "项目已归档", "项目不属于此协作空间", "Todo 标题不能为空",
    "协作空间不存在或尚未加入", "协作空间成员权限已失效，请向空间所有者索取新邀请。",
    "协作空间服务器拒绝了此操作，请刷新并核对权限或 Todo 版本。",
  ].includes(error.message) ? error.message : null;
}

type CaptureDraft = {
  text: string;
  initialPrompt: string | null;
  doneWhen: string | null;
  dueDate: string | null;
  plannedStart: string;
  priority: Priority | null;
  quadrant: Quadrant | null;
  tagsText: string;
  workspaceChoice: string | null;
  groupChoice: string | null;
  checkoutMode: SessionCheckoutMode | null;
  baseBranch: string | null;
  unconfirmed: boolean;
  sharedReview: SharedCaptureTarget | null;
  pending: CaptureSubmission | null;
  editingPending: boolean;
  todoSaved: boolean;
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
    text: "", initialPrompt: "", doneWhen: null, dueDate: null, plannedStart: "",
    priority: null, quadrant: null, tagsText: "",
    workspaceChoice: workspaceId || null,
    groupChoice: groupId ?? null, checkoutMode: null, baseBranch: null,
    unconfirmed: false, sharedReview: null,
    pending: null, editingPending: false, todoSaved: false,
  };
  let snapshot: Snapshot = { draft: initial, operation: null };
  try {
    const saved = JSON.parse(storage?.getItem(key) ?? "null") as Partial<CaptureDraft> | null;
    if (typeof saved?.text === "string") {
      snapshot = {
        operation: null,
        draft: {
          text: saved.text,
          // Older Todo drafts hold both the title and description in text.
          initialPrompt: typeof saved.initialPrompt === "string" ? saved.initialPrompt : null,
          doneWhen: typeof saved.doneWhen === "string" ? saved.doneWhen : null,
          dueDate: typeof saved.dueDate === "string" ? saved.dueDate : null,
          plannedStart: typeof saved.plannedStart === "string" ? saved.plannedStart : "",
          priority: saved.priority === "low" || saved.priority === "medium" || saved.priority === "high" || saved.priority === "urgent"
            ? saved.priority : null,
          quadrant: saved.quadrant === "urgent_important" || saved.quadrant === "not_urgent_important" ||
            saved.quadrant === "urgent_not_important" || saved.quadrant === "not_urgent_not_important"
            ? saved.quadrant : null,
          tagsText: typeof saved.tagsText === "string" ? saved.tagsText : "",
          workspaceChoice: saved.workspaceChoice === null || typeof saved.workspaceChoice === "string"
            ? saved.workspaceChoice : initial.workspaceChoice,
          groupChoice: saved.groupChoice === null || typeof saved.groupChoice === "string"
            ? saved.groupChoice : initial.groupChoice,
          checkoutMode: saved.checkoutMode === "worktree" || saved.checkoutMode === "local"
            ? saved.checkoutMode : null,
          baseBranch: typeof saved.baseBranch === "string" && saved.baseBranch.trim()
            ? saved.baseBranch.trim() : null,
          unconfirmed: saved.unconfirmed === true,
          sharedReview: savedSharedTarget(saved.sharedReview),
          pending: typeof saved.pending?.params?.requestId === "string" && (
            saved.pending.method === "todo.create" || saved.pending.method === "session.create" ||
            saved.pending.method === "inbox.capture"
          ) ? saved.pending : null,
          editingPending: saved.editingPending === true && saved.todoSaved !== true,
          todoSaved: saved.todoSaved === true,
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
    beginSharedSubmission(target: SharedCaptureTarget) {
      if (snapshot.operation || snapshot.draft.pending || snapshot.draft.unconfirmed) return false;
      // There is no shared creation replay key, including after a renderer reload.
      publish({ ...snapshot.draft, unconfirmed: true, sharedReview: target }, "submit");
      return true;
    },
    beginSubmission(submission?: CaptureSubmission) {
      const { draft } = snapshot;
      let pending = draft.pending ?? submission;
      if (snapshot.operation || draft.unconfirmed || !pending) return null;
      if (!draft.todoSaved && draft.editingPending && submission && submissionPayload(pending) !== submissionPayload(submission)) {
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
