import { useEffect, useMemo, useState } from "react";
import type { AcpOptionSelection, Agent, ConversationCatalogParams, RuntimeKind, Session, SessionEvent } from "../protocol";
import { isElevatedMode, NATIVE_FULL_ACCESS } from "../lib/antigravityPermissions";
import { useApp } from "../state";

export type NativeCommand = { name: string; description: string; inputHint?: string };
export type NativeModel = { id: string; name: string; description?: string; provider?: string };
export type NativeOption = {
  id: string;
  category: string;
  name: string;
  description?: string;
  currentValue?: string;
  choices: Array<{ value: string; name: string; description?: string; disabled?: boolean }>;
};
export type NativeCatalog = {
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

function normalizedModeValue(value: string) {
  return value.replace(/[^a-z0-9]/gi, "").toLowerCase();
}

function isKnownNonModeConfigId(configId: string) {
  return configId === "model" || configId === "thought_level"
    || configId === "effort" || configId === "reasoning_effort";
}

function looksLikeOtherMode(selection: AcpOptionSelection) {
  if (selection.configId === "mode") return true;
  if (isKnownNonModeConfigId(selection.configId)) return false;
  const configId = selection.configId.toLowerCase();
  const value = normalizedModeValue(selection.value);
  return configId.includes("mode") || configId.includes("permission")
    || ["acceptedits", "autoacceptedits", "auto", "approveforme", "fullaccess",
      "nativefullaccess", "dangerouslyskippermissions", "bypasspermissions"].includes(value);
}

function hasAuthorizedLaunchMode(options: readonly AcpOptionSelection[] | null | undefined) {
  if (!options) return false;
  return options.filter((selection) => selection.value === NATIVE_FULL_ACCESS).length === 1
    && options.some((selection) => selection.configId === "mode" && selection.value === NATIVE_FULL_ACCESS)
    && options.every((selection) => selection.value === NATIVE_FULL_ACCESS || !looksLikeOtherMode(selection));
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
  const reportedPermissionMode = useMemo(() => {
    if (!session || !supported || !events?.length) return undefined;
    for (let index = events.length - 1; index >= 0; index -= 1) {
      const event = events[index];
      if (event.sessionId !== session.id) continue;
      const data = event.data as { composer?: { permissionMode?: string } } | undefined;
      if (data?.composer?.permissionMode) return data.composer.permissionMode;
    }
  }, [events, session?.id, runtime]);
  const hasReportedOptions = Boolean(session && reportedOptions?.length);
  const sessionLaunchFullAccess = useMemo(
    () => hasAuthorizedLaunchMode(session?.acpOptions),
    [session?.id, session?.acpOptions],
  );
  const nativeOptions = useMemo(() => {
    const rawOptions = (hasReportedOptions ? reportedOptions : undefined) ?? catalog?.options ?? [];
    if (runtime !== "antigravity" && runtime !== "dsh") return rawOptions;
    return rawOptions.map((option) => {
      if (option.category !== "mode") return option;
      let choices = option.choices.map((choice) => ({ ...choice }));
      if (!session) {
        const agentDefaultMode = runtime === "antigravity"
          ? agent?.antigravityPermissionMode
          : runtime === "dsh" ? agent?.dshPermissionMode : undefined;
        const previewMode = agentDefaultMode && !isElevatedMode(agentDefaultMode)
          && choices.some((choice) => choice.value === agentDefaultMode) ? agentDefaultMode : undefined;
        if (previewMode) return { ...option, currentValue: previewMode, choices };
        if (choices.length === 1 && choices[0].value === NATIVE_FULL_ACCESS) {
          return { ...option, currentValue: NATIVE_FULL_ACCESS, choices };
        }
        return option;
      }
      const launchFullAccess = sessionLaunchFullAccess
        || reportedPermissionMode === NATIVE_FULL_ACCESS
        || (!reportedPermissionMode && option.currentValue === NATIVE_FULL_ACCESS);
      if (!hasReportedOptions) {
        // A catalog describes a new conversation. An existing session may only
        // report startup-only full access as its own current mode.
        if (launchFullAccess) {
          if (!choices.some((choice) => choice.value === NATIVE_FULL_ACCESS)) {
            choices = [...choices, { value: NATIVE_FULL_ACCESS, name: "完全访问" }];
          }
          choices = choices.map((choice) => choice.value === NATIVE_FULL_ACCESS
            ? choice : { ...choice, disabled: true });
          return { ...option, currentValue: NATIVE_FULL_ACCESS, choices };
        }
        return {
          ...option,
          currentValue: undefined,
          choices: choices.filter((choice) => choice.value !== NATIVE_FULL_ACCESS),
        };
      }
      if (launchFullAccess) {
        if (!choices.some((choice) => choice.value === NATIVE_FULL_ACCESS)) {
          choices = [...choices, { value: NATIVE_FULL_ACCESS, name: "完全访问" }];
        }
        choices = choices.map((choice) => choice.value === NATIVE_FULL_ACCESS
          ? choice : { ...choice, disabled: true });
        return { ...option, currentValue: NATIVE_FULL_ACCESS, choices };
      }
      const validValue = (value: string | undefined) => Boolean(value && choices.some((choice) => choice.value === value));
      const reportedCurrent = validValue(reportedPermissionMode) ? reportedPermissionMode : undefined;
      const nativeCurrent = validValue(option.currentValue) ? option.currentValue : undefined;
      const effectiveCurrent = reportedCurrent ?? nativeCurrent
        ?? (choices.length === 1 && choices[0].value === NATIVE_FULL_ACCESS ? NATIVE_FULL_ACCESS : undefined);
      choices = effectiveCurrent === NATIVE_FULL_ACCESS
        ? choices.map((choice) => choice.value === NATIVE_FULL_ACCESS ? choice : { ...choice, disabled: true })
        : choices.map((choice) => choice.value === NATIVE_FULL_ACCESS ? { ...choice, disabled: true } : choice);
      return { ...option, currentValue: effectiveCurrent, choices };
    });
  }, [reportedOptions, hasReportedOptions, catalog?.options, runtime, session, sessionLaunchFullAccess, reportedPermissionMode,
    agent?.antigravityPermissionMode, agent?.dshPermissionMode]);
  const remembered = useMemo(() => {
    return supported && workspaceId && !preferAgentPreset
      ? readChoicePreferences<Preferences>(projectKey) ?? {} : {};
  }, [supported, workspaceId, projectKey, preferAgentPreset]);
  const draftChoices = draft?.key === key ? draft.choices : undefined;
  const explicit = draftChoices ?? remembered;
  const validChoices = catalog?.modelChoices ?? [];
  const model = !session ? validChoices.some((choice) => choice.id === explicit.model)
    ? explicit.model : catalog?.configuredModelChoiceId || catalog?.modelChoiceId : undefined;
  const selected = session ? (session.acpOptions ?? []) : (explicit.options ?? []);
  const choices = selected.filter(({ configId, value }) => {
    const option = nativeOptions.find((entry) => entry.id === configId);
    if (!option || option.category === "model") return false;
    if (!session && !draftChoices && option.category === "mode" && isElevatedMode(value)) return false;
    return option.choices.some((entry) => entry.value === value && !entry.disabled);
  });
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
      option.id === configId && option.choices.some((choice) => choice.value === value && !choice.disabled))) return;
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

  function safeDefaultOptions() {
    return choices.filter((choice) => {
      const option = nativeOptions.find((entry) => entry.id === choice.configId);
      return !(option?.category === "mode" && isElevatedMode(choice.value));
    });
  }

  return {
    catalog, model, choices, nativeOptions, pending, chooseModel, chooseOption,
    resetDraft: () => setDraft(undefined),
    saveProjectDefault: (modelId: string | undefined) => writeChoicePreferences(projectKey, {
      model: modelId, options: safeDefaultOptions(),
    }),
    clearProjectDefault: () => removeChoicePreferences(projectKey),
  };
}
