import { useEffect, useMemo, useRef, useState } from "react";
import type { AcpOptionSelection, Agent, ConversationCatalogParams, RuntimeKind, Session, SessionEvent } from "../protocol";
import {
  DSH_LAUNCH_PERMISSION,
  dshLaunchPermissionLockedReason,
  isDshLaunchPermissionOption,
  isElevatedMode,
  mergeDshLaunchChoices,
  NATIVE_FULL_ACCESS,
  nativeReconnectBlockedReason,
} from "../lib/antigravityPermissions";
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
  locked?: boolean;
  lockedReason?: string;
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

function prepareDshLaunchOption(
  rawOptions: readonly NativeOption[],
  catalog: NativeCatalog | undefined,
  session: Session | undefined,
  agentDefaultMode: string | null | undefined,
): NativeOption | undefined {
  const catalogLaunch = catalog?.options?.find(isDshLaunchPermissionOption);
  const rawLaunch = rawOptions.find(isDshLaunchPermissionOption);
  const recorded = session?.acpOptions?.find((selection) => selection.configId === DSH_LAUNCH_PERMISSION)?.value;
  if (!catalogLaunch && !rawLaunch && !recorded) return undefined;
  if (!session && !catalogLaunch && !rawLaunch) return undefined;
  const source = rawLaunch ?? catalogLaunch;
  const choices = mergeDshLaunchChoices(source?.choices);
  const name = source?.name?.trim() || "权限";
  if (!session) {
    const previewMode = agentDefaultMode && !isElevatedMode(agentDefaultMode)
      && choices.some((choice) => choice.value === agentDefaultMode) ? agentDefaultMode : undefined;
    return {
      id: DSH_LAUNCH_PERMISSION,
      category: "mode",
      name,
      currentValue: previewMode ?? source?.currentValue,
      choices,
    };
  }
  if (recorded && !choices.some((choice) => choice.value === recorded)) {
    choices.push({ value: recorded, name: recorded });
  }
  return {
    id: DSH_LAUNCH_PERMISSION,
    category: "mode",
    name,
    // An existing session only trusts the selection recorded at creation.
    // Catalog defaults describe a new conversation and must not masquerade
    // as the active launch permission of an older session.
    currentValue: recorded,
    choices,
    locked: true,
    lockedReason: dshLaunchPermissionLockedReason(Boolean(recorded)),
  };
}

export function useAcpConversation(
  session: Session | undefined, agent: Agent | undefined, events: SessionEvent[] | undefined,
  workspaceId: string | undefined, todoId: string | undefined, groupId: string | undefined, connected: boolean,
  preferAgentPreset: boolean, runtimeOverride?: RuntimeKind, hasPendingQuestion = false,
) {
  const { rpc } = useApp();
  const agentId = session?.agentId ?? agent?.id;
  const runtime = session?.runtime ?? runtimeOverride ?? agent?.runtime;
  const supported = runtime === "dsh" || runtime === "antigravity";
  const key = [runtime, agentId, workspaceId, todoId, groupId].map((part) => part ?? "").join(":");
  const projectKey = `agenta.acp.default:${runtime}:${agentId}:${workspaceId}`;
  const [response, setResponse] = useState<{ key: string; catalog: NativeCatalog }>();
  const [draft, setDraft] = useState<{ key: string; choices: Preferences }>();
  const [pendingSessionId, setPendingSessionId] = useState<string>();
  const pendingRef = useRef<string | null>(null);
  const pending = Boolean(session && pendingSessionId === session.id);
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
  // A session that recorded a real ACP mode must never be treated as an old
  // DSH session missing its launch permission.
  const sessionRealMode = Boolean(session?.acpOptions?.some((selection) =>
    selection.configId !== DSH_LAUNCH_PERMISSION && looksLikeOtherMode(selection)));
  const sessionLaunchFullAccess = hasAuthorizedLaunchMode(session?.acpOptions);
  // Reconnecting launch-time full access requires the live session to have
  // reported its own real `mode` selector, not just a catalog probe.
  const reportedModeSelectorReady = Boolean(
    session && reportedOptions?.some(
      (entry) => entry.category === "mode" && entry.id === "mode"
        && Array.isArray(entry.choices) && entry.choices.length > 0,
    ),
  );
  const reconnectBlockedReason = runtime === "antigravity"
    ? nativeReconnectBlockedReason(session, hasPendingQuestion, reportedModeSelectorReady)
    : undefined;
  const nativeOptions = useMemo(() => {
    let rawOptions = (hasReportedOptions ? reportedOptions : undefined) ?? catalog?.options ?? [];
    if (runtime !== "antigravity" && runtime !== "dsh") return rawOptions;
    const catalogMode = catalog?.options?.find((entry) => entry.category === "mode");
    // An Agent default only belongs to its own runtime. A cross-runtime draft
    // switched to DSH must not inherit another runtime's saved default.
    const agentDefaultMode = agent?.runtime === runtime
      ? runtime === "antigravity"
        ? agent?.antigravityPermissionMode
        : runtime === "dsh" ? agent?.dshPermissionMode : undefined
      : undefined;
    if (runtime === "dsh") {
      const catalogRealMode = Boolean(catalog?.options?.some((entry) =>
        entry.category === "mode" && !isDshLaunchPermissionOption(entry)));
      const hasRealMode = sessionRealMode || catalogRealMode || rawOptions.some((entry) =>
        entry.category === "mode" && !isDshLaunchPermissionOption(entry));
      if (hasRealMode) {
        // A real ACP mode stays dynamic; a launch preset must not shadow it.
        rawOptions = rawOptions.filter((entry) => !isDshLaunchPermissionOption(entry));
      } else {
        const launch = prepareDshLaunchOption(rawOptions, catalog, session, agentDefaultMode);
        if (launch) {
          const index = rawOptions.findIndex(isDshLaunchPermissionOption);
          rawOptions = index >= 0
            ? rawOptions.map((entry, entryIndex) => entryIndex === index ? launch : entry)
            : [...rawOptions, launch];
        }
      }
    }
    return rawOptions.map((option) => {
      if (option.category !== "mode") return option;
      if (runtime === "dsh" && isDshLaunchPermissionOption(option)) return option;
      let choices = option.choices.map((choice) => ({ ...choice }));
      if (!session) {
        const previewMode = agentDefaultMode && !isElevatedMode(agentDefaultMode)
          && choices.some((choice) => choice.value === agentDefaultMode) ? agentDefaultMode : undefined;
        if (previewMode) return { ...option, currentValue: previewMode, choices };
        if (choices.length === 1 && choices[0].value === NATIVE_FULL_ACCESS) {
          return { ...option, currentValue: NATIVE_FULL_ACCESS, choices };
        }
        return option;
      }
      const sessionSelectedMode = session.acpOptions?.find((selection) => selection.configId === option.id)?.value;
      // Only a confirmed launch or a matching live selector and catalog may
      // expose the reserved flag. Prefer the provider's own full-access mode.
      const launched = runtime === "antigravity" && (sessionLaunchFullAccess
        || reportedPermissionMode === NATIVE_FULL_ACCESS
        || (!reportedPermissionMode && hasReportedOptions && option.currentValue === NATIVE_FULL_ACCESS));
      const launchAvailable = runtime === "antigravity" && reportedModeSelectorReady
        && option.id === "mode" && catalogMode?.id === "mode"
        && catalogMode.choices.some((choice) => choice.value === NATIVE_FULL_ACCESS)
        && ![...choices, ...catalogMode.choices].some((choice) => choice.value === "full-access");
      choices = choices.filter((choice) => choice.value !== NATIVE_FULL_ACCESS);
      if (launched || launchAvailable) {
        choices.push({ value: NATIVE_FULL_ACCESS, name: "完全访问" });
      }

      const validChoice = (value: string | undefined) => Boolean(value && choices.some((choice) => choice.value === value));
      const reportedCurrent = validChoice(reportedPermissionMode) ? reportedPermissionMode : undefined;
      const reportedOptionCurrent = hasReportedOptions && validChoice(option.currentValue) ? option.currentValue : undefined;
      const sessionCurrent = validChoice(sessionSelectedMode) ? sessionSelectedMode : undefined;
      const currentValue = (launched ? NATIVE_FULL_ACCESS : undefined)
        ?? reportedCurrent
        ?? reportedOptionCurrent
        ?? sessionCurrent
        ?? (choices.length === 1 && choices[0].value === NATIVE_FULL_ACCESS ? NATIVE_FULL_ACCESS : undefined);
      if (reconnectBlockedReason) {
        choices = choices.map((choice) => (choice.value === NATIVE_FULL_ACCESS) !== launched
          ? { ...choice, disabled: true } : choice);
      }
      return { ...option, currentValue, choices };
    });
  }, [reportedOptions, hasReportedOptions, catalog?.options, runtime, session, reportedPermissionMode, reconnectBlockedReason,
    sessionLaunchFullAccess, reportedModeSelectorReady, sessionRealMode,
    agent?.runtime, agent?.antigravityPermissionMode, agent?.dshPermissionMode]);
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
  const reportedModeOverrides = Boolean(
    mode && !mode.locked && reportedPermissionMode
    && (!sessionLaunchFullAccess || reportedPermissionMode === NATIVE_FULL_ACCESS)
    && mode.choices.some((choice) => choice.value === reportedPermissionMode),
  );
  if (mode && reportedModeOverrides && reportedPermissionMode) {
    const index = choices.findIndex((choice) => choice.configId === mode.id);
    const selection = { configId: mode.id, value: reportedPermissionMode };
    if (index < 0) choices.push(selection);
    else choices[index] = selection;
  }

  // Existing Antigravity sessions also need the catalog's real choices to know
  // whether the runtime can reconnect the original conversation with launch-time
  // full access. DSH fetches lazily when no real ACP mode was reported so it can
  // learn whether native launch presets are available.
  const reportedRealMode = Boolean(reportedOptions?.some((entry) =>
    entry.category === "mode" && !isDshLaunchPermissionOption(entry)));
  const shouldFetchCatalog = supported && (!session
    || runtime === "antigravity"
    || (events !== undefined && (runtime === "dsh" ? !reportedRealMode && !sessionRealMode : !reportedOptions?.length)));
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
    if (session && pendingRef.current === session.id) return;
    if (!session) {
      setDraft({ key, choices: { model: modelId, options: choices } });
    } else {
      const targetSessionId = session.id;
      pendingRef.current = targetSessionId;
      setPendingSessionId(targetSessionId);
      try {
        const option = nativeOptions.find((option) => option.category === "model" &&
          option.choices.some((entry) => entry.value === modelId));
        if (option) {
          await rpc("session.configureAcpOption", { sessionId: targetSessionId, configId: option.id, value: modelId });
        } else {
          await rpc("session.configureAcpModel", { sessionId: targetSessionId, modelId });
        }
      } catch { /* The RPC client displays the error. */ }
      finally {
        if (pendingRef.current === targetSessionId) {
          pendingRef.current = null;
          setPendingSessionId(undefined);
        }
      }
    }
  }

  async function chooseOption(configId: string, value: string) {
    if (session && pendingRef.current === session.id) return false;
    const option = nativeOptions.find((entry) => entry.id === configId);
    if (!option || option.category === "model" || (session && option.locked)
      || !option.choices.some((choice) => choice.value === value && !choice.disabled)) return false;
    if (session && choices.some((choice) => choice.configId === configId && choice.value === value)) return true;
    const next = [...choices.filter((choice) => choice.configId !== configId), { configId, value }];
    if (!session) {
      setDraft({ key, choices: { model, options: next } });
      return true;
    }
    if (!connected) return false;
    const targetSessionId = session.id;
    pendingRef.current = targetSessionId;
    setPendingSessionId(targetSessionId);
    try {
      await rpc("session.configureAcpOption", { sessionId: targetSessionId, configId, value });
      return true;
    } catch { /* The RPC client displays the error. */
      return false;
    } finally {
      if (pendingRef.current === targetSessionId) {
        pendingRef.current = null;
        setPendingSessionId(undefined);
      }
    }
  }

  function safeDefaultOptions() {
    return choices.filter((choice) => {
      const option = nativeOptions.find((entry) => entry.id === choice.configId);
      return !(option?.category === "mode" && isElevatedMode(choice.value));
    });
  }

  return {
    catalog, model, choices, nativeOptions, pending, reconnectBlockedReason, chooseModel, chooseOption,
    resetDraft: () => setDraft(undefined),
    saveProjectDefault: (modelId: string | undefined) => writeChoicePreferences(projectKey, {
      model: modelId, options: safeDefaultOptions(),
    }),
    clearProjectDefault: () => removeChoicePreferences(projectKey),
  };
}
