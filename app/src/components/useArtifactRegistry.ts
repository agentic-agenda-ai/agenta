import { useCallback, useEffect, useEffectEvent, useMemo, useState } from "react";
import type { ConversationArtifact, PinArtifactParams, Session } from "../protocol";
import { createKnownArtifactMatcher } from "../lib/conversation-links";
import { artifactCanonicalKey } from "../lib/conversation-artifacts";
import { t } from "../lib/i18n";
import { runtimeCapabilities, usesReconnectPermissionSwitch } from "../lib/runtimeCapabilities";
import { useApp } from "../state";

type Index = { id: string; items?: ConversationArtifact[]; failed?: boolean };

export function useArtifactRegistry(session: Session | undefined, todoId?: string, loadTodo = false) {
  const { rpc, connection, onEvent, bootstrap, toast } = useApp();
  const [index, setIndex] = useState<Index>();
  const [aggregate, setAggregate] = useState<Index>();
  const [selectedTodo, selectTodo] = useState<string>();
  const [revision, refresh] = useState(0);
  const id = session?.id;
  const online = connection === "online";
  const retry = useCallback(() => refresh(n => n + 1), []);
  const members = todoId && loadTodo ? JSON.stringify(bootstrap?.sessions.filter(s =>
    s.todoId === todoId && s.status !== "archived").map(s => s.id).sort() ?? []) : "";

  const hasNativeFiles = useEffectEvent((target: string) => {
    const owner = target === id ? session : bootstrap?.sessions.find(entry => entry.id === target);
    return !!owner?.nativeSessionId && usesReconnectPermissionSwitch(
      runtimeCapabilities(owner.runtime, bootstrap?.runtimes, bootstrap?.codexAccounts, owner.codexAccountId),
    );
  });

  useEffect(() => {
    if (!id || !online) return;
    const scope = new Set<string>(members ? JSON.parse(members) : []);
    scope.add(id);
    let timer: number | undefined;
    const off = onEvent(event => {
      if (timer !== undefined) return;
      if (event.type === "artifactsChanged") {
        if (!scope.has(event.sessionId)) return;
      } else if (event.type === "sessionEvent") {
        const { kind, sessionId } = event.event;
        if (!scope.has(sessionId) || (kind !== "turn_completed" &&
          !(kind === "tool_completed" && hasNativeFiles(sessionId)))) return;
      } else return;
      timer = window.setTimeout(() => { timer = undefined; retry(); }, 160);
    });
    window.addEventListener("focus", retry);
    return () => {
      off();
      window.removeEventListener("focus", retry);
      window.clearTimeout(timer);
    };
  }, [id, online, onEvent, members, retry]);

  useEffect(() => {
    if (!id || !online) return;
    let active = true;
    // Keep the current conversation responsive during a cold backfill of other sessions.
    void rpc<ConversationArtifact[]>("session.artifacts", { sessionId: id }, { quiet: true })
      .then(items => { if (active) setIndex({ id, items: items.map(a => ({ ...a, sessionId: id })) }); })
      .catch(() => { if (active) setIndex(old => ({ id, failed: true, items: old?.id === id ? old.items : undefined })); });
    return () => { active = false; };
  }, [online, rpc, id, revision, session?.nativeSessionId, session?.worktreePath]);

  useEffect(() => {
    if (!todoId || !loadTodo || !online) return;
    let active = true;
    void rpc<ConversationArtifact[]>("todo.artifacts", { todoId }, { quiet: true })
      .then(items => { if (active) setAggregate({ id: todoId, items }); })
      .catch(() => { if (active) setAggregate(old => ({ id: todoId, failed: true, items: old?.id === todoId ? old.items : undefined })); });
    return () => { active = false; };
  }, [loadTodo, online, rpc, todoId, members, revision]);

  const pin = useCallback(async (item: ConversationArtifact) => {
    if (!item.sessionId) return;
    const params: PinArtifactParams = { sessionId: item.sessionId, path: item.path, source: item.source, pinned: !item.pinned };
    try {
      await rpc("session.pinArtifact", params, { quiet: true });
      retry();
    } catch {
      toast(t("无法更新产物置顶状态"), "error");
    }
  }, [retry, rpc, toast]);

  const current = index?.id === id ? index : undefined;
  const all = aggregate?.id === todoId ? aggregate : undefined;
  // The current index drives chat links. Fetch other sessions only when the user opens the index.
  const matcher = useMemo(() => createKnownArtifactMatcher([
    ...(current?.items ?? []), ...(all?.items?.filter(a => a.sessionId !== id) ?? []),
  ]), [id, current?.items, all?.items]);
  const total = useMemo(() => all?.items && new Set(all.items.map(artifactCanonicalKey)).size, [all?.items]);
  const showAll = Boolean(todoId && selectedTodo === todoId);
  const view = showAll ? all : current;
  return {
    artifacts: view?.items ?? [],
    showAll, pin, matcher,
    scope: todoId ? {
      current: current?.items?.length, total,
      select: (all: boolean) => selectTodo(all ? todoId : undefined),
    } : undefined,
    status: t(view?.failed ? "无法读取产物列表" : view?.items ? "这段对话还没有产物。" : online ? "正在读取文件…" : "当前不可用"),
    retry: view?.failed && online ? retry : undefined,
  };
}
