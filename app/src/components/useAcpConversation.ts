import { useEffect, useMemo, useState } from "react";
import type { AcpOptionSelection, Agent, ConversationCatalogParams, RuntimeKind, Session, SessionEvent } from "../protocol";
import { antigravityPermissionModes, dshPermissionModes } from "../lib/antigravityPermissions";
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

export function removeChoicePreferences(key: string) {
  try { localStorage.removeItem(key); } catch { /* Ignore storage unavailability. */ }
}

export function useAcpConversation(
  session: Session | undefined, agent: Agent | undefined, events: SessionEvent[] | undefined,
  workspaceId: string | undefined, todoId: string | undefined, groupId: string | undefined, connected: boolean,
  preferAgentPreset: boolean, runtimeOverride?: RuntimeKind,
) {
  const { rpc } = useApp();
  const agentId = session?.agentId ?? agent?.id;
  const runtime = session?.runtime ?? runtimeOverride ?? agent?.runtime;
  const supported = runtime === "dsh" || runtime === "antigravity";
  const draftPermissionMode = !session
    ? agent?.runtime === "antigravity"
      ? agent.antigravityPermissionMode
      : agent?.runtime === "dsh"
        ? agent.dshPermissionMode
        : undefined
    : undefined;
  const key = [runtime, agentId, workspaceId, todoId, groupId].map((part) => part ?? "").join(":");
  const projectKey = `agenta.acp.default:${runtime}:${agentId}:${workspaceId}`;
  const [response, setResponse] = useState<{ key: string; catalog: NativeCatalog }>();
  const [draft, setDraft] = useState<{ key: string; choices: Preferences }>();
  const [pending, setPending] = useState(false);
  const catalog = response?.key === key ? response.catalog : undefined;
  const reportedOptions = useMemo(() => {
    if (!session || !events?.length) return undefined;
    for (let index = events.length - 1; index >= 0; index -= 1) {
      const event = events[index];
      if (event.sessionId !== session.id) continue;
      const data = event.data as { composer?: { options?: unknown } } | undefined;
      const options = data?.composer?.options;
      if (Array.isArray(options)) return options as NativeOption[];
    }
  }, [events, session?.id]);
  const nativeOptions = useMemo(() => {
    const rawOptions = (reportedOptions?.length ? reportedOptions : undefined) ?? catalog?.options ?? [];
    if (runtime !== "antigravity" && runtime !== "dsh") return rawOptions;
    if (runtime === "dsh") {
      if (rawOptions.some((option) => option.category === "mode")) return rawOptions;
      return [
        ...rawOptions,
        {
          id: "mode",
          category: "mode",
          name: "权限",
          currentValue: draftPermissionMode ?? "default",
          choices: [...dshPermissionModes],
        },
      ];
    }
    let hasModeOption = false;
    const mapped = rawOptions.map((option) => {
      if (option.category !== "mode") return option;
      hasModeOption = true;
      const rawValues = new Set(option.choices.map((choice) => choice.value));
      const hasDefault = rawValues.has("default");
      const choices = antigravityPermissionModes.filter((choice) =>
        choice.value === "full-access" ? hasDefault : rawValues.has(choice.value),
      );
      // Preview the Agent default without sending it as an explicit draft override.
      const previewMode = draftPermissionMode && (
        choices.find((choice) => choice.value === draftPermissionMode)?.value ??
        choices.find((choice) => choice.value === "default")?.value
      );
      return { ...option, name: "权限", currentValue: previewMode ?? option.currentValue, choices };
    });
    if (!hasModeOption) {
      return [
        ...mapped,
        {
          id: "mode",
          category: "mode",
          name: "权限",
          currentValue: draftPermissionMode ?? "default",
          choices: [...antigravityPermissionModes],
        },
      ];
    }
    return mapped;
  }, [reportedOptions, catalog?.options, runtime, draftPermissionMode]);
  const remembered = useMemo(() => {
    return supported && workspaceId && !preferAgentPreset
      ? readChoicePreferences<Preferences>(projectKey) ?? {} : {};
  }, [supported, workspaceId, projectKey, preferAgentPreset]);
  const explicit = draft?.key === key ? draft.choices : remembered;
  const validChoices = catalog?.modelChoices ?? [];
  const model = !session ? validChoices.some((choice) => choice.id === explicit.model)
    ? explicit.model : catalog?.configuredModelChoiceId || catalog?.modelChoiceId : undefined;
  const selected = session?.acpOptions ?? explicit.options ?? [];
  const reportedPermissionMode = useMemo(() => {
    if (!session || !supported || !events?.length) return undefined;
    for (let index = events.length - 1; index >= 0; index -= 1) {
      const event = events[index];
      if (event.sessionId !== session.id) continue;
      const data = event.data as { composer?: { permissionMode?: string } } | undefined;
      if (data?.composer?.permissionMode) return data.composer.permissionMode;
    }
  }, [events, session?.id, runtime]);
  const choices = selected.filter(({ configId, value }) => nativeOptions.some((option) =>
    option.id === configId && option.category !== "model" && option.choices.some((entry) => entry.value === value)));
  const mode = nativeOptions.find((option) => option.category === "mode");
  if (mode && reportedPermissionMode && mode.choices.some((choice) => choice.value === reportedPermissionMode)) {
    const index = choices.findIndex((choice) => choice.configId === mode.id);
    const selection = { configId: mode.id, value: reportedPermissionMode };
    if (index < 0) choices.push(selection);
    else choices[index] = selection;
  }

  const shouldFetchCatalog = supported && (!session || (events !== undefined && !reportedOptions?.length));
  useEffect(() => {
    if (!shouldFetchCatalog || !agentId || !connected) return;
    let active = true;
    const params: ConversationCatalogParams = {
      agentId, todoId: todoId ?? null, groupId: groupId ?? null, workspaceId: workspaceId ?? null,
      temporaryWorkspace: !workspaceId,
      runtimeOverride: runtime && runtime !== agent?.runtime ? runtime : null,
    };
    void rpc<NativeCatalog>("runtime.conversationCatalog", params).then((value) => {
      if (active) setResponse({ key, catalog: value });
    }).catch(() => { if (active) setResponse({ key, catalog: { status: "unavailable" } }); });
    return () => { active = false; };
  }, [shouldFetchCatalog, agent?.runtime, runtime, agentId, connected, key, workspaceId, groupId, todoId, rpc]);

  async function chooseModel(modelId: string) {
    if (pending) return;
    if (!session) {
      setDraft({ key, choices: { model: modelId, options: choices } });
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
      } catch { /* The RPC client displays the error. */ }
      finally { setPending(false); }
    }
  }

  async function chooseOption(configId: string, value: string) {
    if (pending || !nativeOptions.some((option) =>
      option.id === configId && option.choices.some((choice) => choice.value === value))) return;
    const next = [...choices.filter((choice) => choice.configId !== configId), { configId, value }];
    if (!session) {
      setDraft({ key, choices: { model, options: next } });
    } else {
      setPending(true);
      try {
        await rpc("session.configureAcpOption", { sessionId: session.id, configId, value });
      } catch { /* The RPC client displays the error. */ }
      finally { setPending(false); }
    }
  }

  return {
    catalog, model, choices, nativeOptions, pending, chooseModel, chooseOption,
    resetDraft: () => setDraft(undefined),
    saveProjectDefault: (modelId: string | undefined) => writeChoicePreferences(projectKey, { model: modelId, options: choices }),
    clearProjectDefault: () => removeChoicePreferences(projectKey),
  };
}
