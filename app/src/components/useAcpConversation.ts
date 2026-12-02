import { useEffect, useMemo, useState } from "react";
import type { AcpOptionSelection, Agent, ConversationCatalogParams, Session, SessionEvent } from "../protocol";
import { useApp } from "../state";

export type NativeCommand = { name: string; description: string; inputHint?: string };
export type NativeModel = { id: string; name: string; description?: string; provider?: string };
export type NativeOption = {
  id: string;
  category: string;
  name: string;
  description?: string;
  currentValue?: string;
  choices: Array<{ value: string; name: string; description?: string }>;
};
type NativeCatalog = {
  status: "ready" | "unavailable" | "unsupported";
  modelChoices?: NativeModel[];
  modelChoiceId?: string;
  configuredModelChoiceId?: string;
  commands?: NativeCommand[] | null;
  options?: NativeOption[];
};
type Preferences = { model?: string; options?: AcpOptionSelection[] };

export function readChoicePreferences<T>(key: string): T | undefined {
  try { return JSON.parse(localStorage.getItem(key) ?? "null") ?? undefined; }
  catch { return undefined; }
}

export function writeChoicePreferences(key: string, value: unknown) {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* Conversation options still apply. */ }
}

export function useAcpConversation(
  session: Session | undefined, agent: Agent | undefined, events: SessionEvent[] | undefined,
  workspaceId: string | undefined, todoId: string | undefined, groupId: string | undefined, connected: boolean,
) {
  const { rpc } = useApp();
  const agentId = session?.agentId ?? agent?.id;
  const runtime = session?.runtime ?? agent?.runtime;
  const supported = runtime === "dsh" || runtime === "antigravity";
  const key = [runtime, agentId, workspaceId, todoId, groupId].map((part) => part ?? "").join(":");
  const recentKey = `agenta.acp.recent:${runtime}:${agentId}`;
  const projectKey = `agenta.acp.default:${runtime}:${agentId}:${workspaceId}`;
  const [response, setResponse] = useState<{ key: string; catalog: NativeCatalog }>();
  const [draft, setDraft] = useState<{ key: string; choices: Preferences }>();
  const [pending, setPending] = useState(false);
  const catalog = response?.key === key ? response.catalog : undefined;
  const reportedOptions = useMemo(() => {
    if (!session) return undefined;
    for (const event of [...(events ?? [])].reverse()) {
      const data = event.data as { composer?: { options?: unknown } } | undefined;
      const options = data?.composer?.options;
      if (Array.isArray(options)) return options as NativeOption[];
    }
  }, [events, session?.id]);
  const nativeOptions = session ? reportedOptions ?? [] : catalog?.options ?? [];
  const remembered = useMemo(() => {
    if (!supported) return {};
    return (workspaceId && readChoicePreferences<Preferences>(projectKey))
      || readChoicePreferences<Preferences>(recentKey) || {};
  }, [supported, workspaceId, projectKey, recentKey]);
  const explicit = draft?.key === key ? draft.choices : remembered;
  const validChoices = catalog?.modelChoices ?? [];
  const model = !session ? validChoices.some((choice) => choice.id === explicit.model)
    ? explicit.model : catalog?.configuredModelChoiceId || catalog?.modelChoiceId : undefined;
  const selected = session?.acpOptions ?? explicit.options ?? [];
  const choices = selected.filter(({ configId, value }) => nativeOptions.some((option) =>
    option.id === configId && option.category !== "model" && option.choices.some((entry) => entry.value === value)));

  useEffect(() => {
    if (!supported || session || !agentId || !connected) return;
    let active = true;
    const params: ConversationCatalogParams = {
      agentId, todoId: todoId ?? null, groupId: groupId ?? null, workspaceId: workspaceId ?? null,
      temporaryWorkspace: !workspaceId,
    };
    void rpc<NativeCatalog>("runtime.conversationCatalog", params).then((value) => {
      if (active) setResponse({ key, catalog: value });
    }).catch(() => { if (active) setResponse({ key, catalog: { status: "unavailable" } }); });
    return () => { active = false; };
  }, [supported, session, agentId, connected, key, workspaceId, groupId, todoId, rpc]);

  function remember(next: Preferences) {
    setDraft({ key, choices: next });
    writeChoicePreferences(recentKey, next);
  }

  async function chooseModel(modelId: string) {
    if (pending) return;
    if (!session) {
      remember({ model: modelId, options: choices });
    } else {
      setPending(true);
      try {
        const option = nativeOptions.find((option) => option.category === "model" &&
          option.choices.some((entry) => entry.value === modelId));
        if (option) {
          await rpc("session.configureAcpOption", { sessionId: session.id, configId: option.id, value: modelId });
        } else {
          await rpc("session.configureAcpModel", { sessionId: session.id, modelId });
        }
        writeChoicePreferences(recentKey, { model: modelId, options: choices });
      } catch { /* The RPC client displays the error. */ }
      finally { setPending(false); }
    }
  }

  async function chooseOption(configId: string, value: string) {
    if (pending) return;
    const next = [...choices.filter((choice) => choice.configId !== configId), { configId, value }];
    if (!session) {
      remember({ model, options: next });
    } else {
      setPending(true);
      try {
        await rpc("session.configureAcpOption", { sessionId: session.id, configId, value });
        writeChoicePreferences(recentKey, { model: session.model, options: next });
      } catch { /* The RPC client displays the error. */ }
      finally { setPending(false); }
    }
  }

  return {
    catalog, model, choices, nativeOptions, pending, chooseModel, chooseOption,
    saveProjectDefault: (modelId: string | undefined) => writeChoicePreferences(projectKey, { model: modelId, options: choices }),
  };
}
