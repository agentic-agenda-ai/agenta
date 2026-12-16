import { useSyncExternalStore } from "react";
import type { Session } from "../protocol";
import type { ConversationContextRef } from "./conversation-context";

export type ConversationDraft = {
  readonly text: string;
  readonly context: readonly ConversationContextRef[];
  readonly files: readonly File[];
};

type DraftUpdate = Partial<ConversationDraft> | ((draft: ConversationDraft) => Partial<ConversationDraft>);
type DraftSnapshot = { draft: ConversationDraft; ready: boolean; error: Error | null };
type DraftContent = Pick<ConversationDraft, "text" | "context">;
type StoredFile = { bytes?: ArrayBuffer; blob?: Blob; name: string; type: string; lastModified: number };
type DraftSection = "content" | "files";

const emptyDraft: ConversationDraft = { text: "", context: [], files: [] };
const initialSnapshot: DraftSnapshot = { draft: emptyDraft, ready: false, error: null };
const storeName = "drafts";
let databasePromise: Promise<IDBDatabase> | undefined;
let activeDraftKeys: ReadonlySet<string> = new Set();
const draftKeyListeners = new Set<() => void>();
let draftIndexReady = false;
const draftIndexReadyListeners = new Set<() => void>();
let draftIndexHydrationStarted = false;

function markDraftIndexReady() {
  if (draftIndexReady) return;
  draftIndexReady = true;
  draftIndexReadyListeners.forEach((listener) => listener());
}

function isTrackableDraftKey(key: string): boolean {
  return !key.endsWith(":stash");
}

function setDraftKeyActive(key: string, active: boolean) {
  if (!isTrackableDraftKey(key) || activeDraftKeys.has(key) === active) return;
  const next = new Set(activeDraftKeys);
  if (active) next.add(key);
  else next.delete(key);
  activeDraftKeys = next;
  draftKeyListeners.forEach((listener) => listener());
}

export function conversationDraftKey(scope: "session" | "todo" | "standalone", id?: string): string {
  return JSON.stringify([scope, id]);
}

export function hasConversationDraft({ text, files, context }: ConversationDraft) {
  return Boolean(text.trim() || files.length || context.length);
}

function database(): Promise<IDBDatabase> {
  return databasePromise ??= new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open("agenta-conversation-drafts", 1);
    request.onupgradeneeded = () => request.result.createObjectStore(storeName);
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const db = request.result;
      db.onclose = () => { databasePromise = undefined; };
      db.onversionchange = () => {
        db.close();
        databasePromise = undefined;
      };
      resolve(db);
    };
  }).catch((error) => {
    databasePromise = undefined;
    throw error;
  });
}

function readDraft(db: IDBDatabase, key: string): Promise<ConversationDraft> {
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(storeName);
    const store = transaction.objectStore(storeName);
    const content = store.get([key, "content"]);
    const files = store.get([key, "files"]);
    transaction.onabort = () => reject(transaction.error);
    transaction.oncomplete = () => {
      try {
        const savedContent = content.result as DraftContent | undefined;
        const savedFiles = files.result as StoredFile[] | undefined;
        resolve({
          text: savedContent?.text ?? emptyDraft.text,
          context: savedContent?.context ?? emptyDraft.context,
          files: savedFiles?.flatMap(({ bytes, blob, name, type, lastModified }) => {
            const source = bytes ?? blob;
            return source ? [new File([source], name, { type, lastModified })] : [];
          })
            ?? emptyDraft.files,
        });
      } catch (error) {
        reject(error);
      }
    };
  });
}

async function writeDraft(db: IDBDatabase, key: string, draft: ConversationDraft, sections: DraftSection[]): Promise<void> {
  // Electron's file renderer can release Blob-backed clipboard files on
  // navigation. Store the bytes inline so the next renderer owns the copy.
  const files = sections.includes("files") ? await Promise.all(draft.files.map(async (file): Promise<StoredFile> => ({
    bytes: await file.arrayBuffer(), name: file.name, type: file.type, lastModified: file.lastModified,
  }))) : undefined;
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(storeName, "readwrite", { durability: "strict" });
    transaction.oncomplete = () => resolve();
    transaction.onabort = () => reject(transaction.error);
    const store = transaction.objectStore(storeName);
    try {
      // Keep file bytes out of text-only writes, while committing changes to both sections together.
      if (sections.includes("content")) {
        const { text, context } = draft;
        if (text || context.length) store.put({ text, context }, [key, "content"]);
        else store.delete([key, "content"]);
      }
      if (files) {
        if (files.length) store.put(files, [key, "files"]);
        else store.delete([key, "files"]);
      }
    } catch (error) {
      transaction.abort();
      reject(error);
    }
  });
}

function applyUpdate(draft: ConversationDraft, update: DraftUpdate): ConversationDraft {
  const change = typeof update === "function" ? update(draft) : update;
  const text = change.text ?? draft.text;
  const context = change.context ?? draft.context;
  const files = change.files ?? draft.files;
  return text === draft.text && context === draft.context && files === draft.files ? draft : { text, context, files };
}

function storageError(error: unknown): Error {
  return error instanceof Error ? error : new Error("Conversation draft storage is unavailable");
}

function removeSent<T>(current: readonly T[], sent: readonly T[]): readonly T[] {
  const remaining = current.filter((item) => !sent.includes(item));
  return remaining.length === current.length ? current : remaining;
}

class DraftEntry {
  private snapshot = initialSnapshot;
  private listeners = new Set<() => void>();
  private updates: DraftUpdate[] = [];
  private failures = new Map<DraftSection, Error>();
  private loading?: Promise<void>;
  private hydrated = false;
  private writes: Promise<unknown> = Promise.resolve();
  private readonly key: string;

  constructor(key: string) {
    this.key = key;
  }

  getSnapshot = () => this.snapshot;

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    this.hydrate();
    return () => { this.listeners.delete(listener); };
  };

  // Updaters must be pure because they can be replayed against data loaded from disk.
  setDraft = (update: DraftUpdate) => {
    const previous = this.snapshot.draft;
    const draft = applyUpdate(previous, update);
    if (this.hydrated) this.save(previous, draft);
    else {
      this.updates.push(update);
      this.hydrate();
    }
    if (draft !== previous) this.publish({ ...this.snapshot, draft });
  };

  // A send can finish after navigation or after the user has started their next message.
  clearDraft = (sent?: ConversationDraft) => {
    if (!sent) {
      this.setDraft(emptyDraft);
      return;
    }
    this.setDraft((current) => ({
      text: current.text === sent.text ? "" : current.text,
      context: removeSent(current.context, sent.context),
      files: removeSent(current.files, sent.files),
    }));
  };

  private publish(snapshot: DraftSnapshot) {
    const previous = this.snapshot;
    this.snapshot = snapshot;
    if (
      snapshot.ready
      || hasConversationDraft(snapshot.draft)
      || (hasConversationDraft(previous.draft) && !hasConversationDraft(snapshot.draft))
    ) {
      setDraftKeyActive(this.key, hasConversationDraft(snapshot.draft));
    }
    this.listeners.forEach((listener) => listener());
  }

  hasAuthoritativeState() {
    return this.hydrated || this.updates.length > 0;
  }

  async flush() {
    if (this.updates.length) await this.hydrate();
    await this.writes;
    if (this.updates.length || this.failures.size) {
      throw this.snapshot.error ?? new Error("Conversation draft storage is unavailable");
    }
  }

  private hydrate() {
    if (this.loading || this.hydrated) return this.loading;
    this.loading = database().then((db) => readDraft(db, this.key)).then((stored) => {
      const draft = this.updates.reduce(applyUpdate, stored);
      this.updates = [];
      this.loading = undefined;
      this.hydrated = true;
      this.save(stored, draft);
      this.publish({ draft, ready: true, error: null });
    }).catch((error) => {
      this.loading = undefined;
      this.publish({ ...this.snapshot, ready: true, error: storageError(error) });
    });
    return this.loading;
  }

  private save(previous: ConversationDraft, draft: ConversationDraft) {
    const sections: DraftSection[] = [];
    if (draft.text !== previous.text || draft.context !== previous.context || this.failures.has("content")) {
      sections.push("content");
    }
    if (draft.files !== previous.files || this.failures.has("files")) sections.push("files");
    if (!sections.length) return;

    // A slow read of an earlier attachment must not overwrite the next edit.
    this.writes = this.writes.then(database).then((db) => writeDraft(db, this.key, draft, sections)).then(
      () => this.finishWrite(sections, null),
      (error) => this.finishWrite(sections, storageError(error)),
    );
  }

  private finishWrite(sections: DraftSection[], error: Error | null) {
    for (const section of sections) {
      if (error) this.failures.set(section, error);
      else this.failures.delete(section);
    }
    const remainingError = this.failures.values().next().value ?? null;
    if (remainingError !== this.snapshot.error) this.publish({ ...this.snapshot, error: remainingError });
  }
}

// A layout change can mount a second composer for the same conversation before the first unmounts.
const entries = new Map<string, DraftEntry>();

function getEntry(key: string): DraftEntry {
  let entry = entries.get(key);
  if (!entry) {
    entry = new DraftEntry(key);
    entries.set(key, entry);
  }
  return entry;
}

export function getConversationDraft(key: string): ConversationDraft {
  return getEntry(key).getSnapshot().draft;
}

export function setConversationDraft(key: string, update: DraftUpdate): void {
  getEntry(key).setDraft(update);
}

// A manual restore puts the failed message in the editor. Background recovery
// leaves the active draft in place. Neither operation may overwrite the stash.
export function restoreUnsentDraft(key: string, incoming: ConversationDraft, mode: "preserve" | "replace" = "preserve") {
  if (!hasConversationDraft(incoming)) return true;
  const editor = getEntry(key);
  const current = editor.getSnapshot();
  if (!current.ready || current.error) return false;
  if (hasConversationDraft(current.draft)) {
    const stash = getEntry(`${key}:stash`);
    const saved = stash.getSnapshot();
    if (!saved.ready || saved.error || hasConversationDraft(saved.draft)) return false;
    stash.setDraft(mode === "replace" ? current.draft : incoming);
    if (mode === "preserve") return true;
  }
  editor.setDraft(incoming);
  return true;
}

export function useConversationDraft(key: string) {
  const entry = getEntry(key);
  const snapshot = useSyncExternalStore(entry.subscribe, entry.getSnapshot, () => initialSnapshot);
  return { ...snapshot, setDraft: entry.setDraft, clearDraft: entry.clearDraft };
}

export async function flushConversationDrafts() {
  await Promise.all(Array.from(entries.values(), (entry) => entry.flush()));
}

function hydrateDraftIndex() {
  if (draftIndexHydrationStarted || typeof indexedDB === "undefined") {
    if (typeof indexedDB === "undefined") markDraftIndexReady();
    return;
  }
  draftIndexHydrationStarted = true;
  void database().then((db) => new Promise<Set<string>>((resolve, reject) => {
    const found = new Set<string>();
    const transaction = db.transaction(storeName);
    const request = transaction.objectStore(storeName).openCursor();
    transaction.onabort = () => reject(transaction.error);
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor) {
        resolve(found);
        return;
      }
      if (Array.isArray(cursor.key) && cursor.key.length === 2) {
        const [rawKey, section] = cursor.key;
        if (typeof rawKey === "string" && isTrackableDraftKey(rawKey)) {
          if (section === "content") {
            const value = cursor.value as Partial<DraftContent> | undefined;
            if (value?.text?.trim() || value?.context?.length) found.add(rawKey);
          } else if (section === "files" && Array.isArray(cursor.value) && cursor.value.length > 0) {
            found.add(rawKey);
          }
        }
      }
      cursor.continue();
    };
  })).then((idbKeys) => {
    const next = new Set(activeDraftKeys);
    for (const key of idbKeys) {
      if (!entries.get(key)?.hasAuthoritativeState()) next.add(key);
    }
    for (const [key, entry] of entries) {
      if (!isTrackableDraftKey(key) || !entry.hasAuthoritativeState()) continue;
      if (hasConversationDraft(entry.getSnapshot().draft)) next.add(key);
      else next.delete(key);
    }
    if (next.size !== activeDraftKeys.size || Array.from(next).some((key) => !activeDraftKeys.has(key))) {
      activeDraftKeys = next;
      draftKeyListeners.forEach((listener) => listener());
    }
    markDraftIndexReady();
  }).catch(() => {
    draftIndexHydrationStarted = false;
    markDraftIndexReady();
  });
}

function subscribeDraftKeys(listener: () => void) {
  draftKeyListeners.add(listener);
  hydrateDraftIndex();
  return () => { draftKeyListeners.delete(listener); };
}

export function useDraftKeys(): ReadonlySet<string> {
  return useSyncExternalStore(subscribeDraftKeys, () => activeDraftKeys, () => activeDraftKeys);
}

function subscribeDraftIndexReady(listener: () => void) {
  draftIndexReadyListeners.add(listener);
  hydrateDraftIndex();
  return () => { draftIndexReadyListeners.delete(listener); };
}

export function useDraftIndexReady(): boolean {
  return useSyncExternalStore(subscribeDraftIndexReady, () => draftIndexReady, () => false);
}

export type ParsedConversationDraftKey =
  | { scope: "session"; id: string }
  | { scope: "todo"; todoId: string; draftId?: string }
  | { scope: "standalone"; id?: string };

export function parseConversationDraftKey(key: string): ParsedConversationDraftKey | null {
  try {
    const parsed = JSON.parse(key);
    if (!Array.isArray(parsed) || typeof parsed[0] !== "string") return null;
    const [scope, rawId] = parsed;
    if (scope === "session") {
      return typeof rawId === "string" && rawId ? { scope: "session", id: rawId } : null;
    }
    if (scope === "todo") {
      if (typeof rawId !== "string" || !rawId) return null;
      const colon = rawId.indexOf(":");
      if (colon > 0 && colon < rawId.length - 1) {
        return { scope: "todo", todoId: rawId.slice(0, colon), draftId: rawId.slice(colon + 1) };
      }
      return { scope: "todo", todoId: rawId };
    }
    if (scope === "standalone") {
      return { scope: "standalone", id: typeof rawId === "string" && rawId ? rawId : undefined };
    }
    return null;
  } catch {
    return null;
  }
}

export function collectDraftTargets(
  keys: Iterable<string>,
  sessions: readonly Pick<Session, "id" | "todoId">[] = [],
): { todoIds: Set<string>; sessionIds: Set<string>; standaloneDraftCount: number } {
  const todoIds = new Set<string>();
  const sessionIds = new Set<string>();
  let standaloneDraftCount = 0;
  const sessionTodoMap = new Map<string, string>();
  for (const session of sessions) {
    if (session.todoId) sessionTodoMap.set(session.id, session.todoId);
  }
  for (const key of keys) {
    const parsed = parseConversationDraftKey(key);
    if (!parsed) continue;
    if (parsed.scope === "session") {
      sessionIds.add(parsed.id);
      const todoId = sessionTodoMap.get(parsed.id);
      if (todoId) todoIds.add(todoId);
    } else if (parsed.scope === "todo") {
      todoIds.add(parsed.todoId);
    } else if (parsed.scope === "standalone") {
      standaloneDraftCount += 1;
    }
  }
  return { todoIds, sessionIds, standaloneDraftCount };
}
