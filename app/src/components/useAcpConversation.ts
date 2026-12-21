import { useEffect, useMemo, useRef, useState } from "react";
import type { AcpOptionSelection, Agent, ConversationCatalogParams, RuntimeKind, RuntimeModeOption, Session, SessionEvent } from "../protocol";
import {
  DSH_LAUNCH_PERMISSION,
  dshLaunchPermissionLockedReason,
  isDshLaunchPermissionOption,
  NATIVE_FULL_ACCESS,
  nativeReconnectBlockedReason,
  type NativeModeChoice,
} from "../lib/antigravityPermissions";
import { effectiveDefaultPermissionMode } from "../lib/permissionDefaults";
import { isProviderUnrestrictedMode } from "../lib/permissionModes";
import { permissionModeChoicesFromOption, permissionModeOptionFromRuntime } from "../lib/runtimeModeOption";
import {
  runtimeCapabilities,
  usesAcpConfigOptions,
  usesAntigravityPermissionPreset,
  usesDshPermissionPreset,
} from "../lib/runtimeCapabilities";
import { useApp } from "../state";

export type NativeCommand = { name: string; description: string; inputHint?: string };
export type NativeModel = { id: string; name: string; description?: string; provider?: string };
export type NativeOption = {
  id: string;
  category: string;
  name: string;
  description?: string;
  currentValue?: string;
  choices: NativeModeChoice[];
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

function runtimeModeOptionAsNative(option: RuntimeModeOption | undefined): NativeOption | undefined {
  if (!option) return undefined;
  const choices = permissionModeChoicesFromOption(option);
  if (!choices.length) return undefined;
  return {
    id: option.id,
    category: "mode",
    name: option.name,
    currentValue: option.currentValue ?? undefined,
    choices,
  };
}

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
  preferAgentPreset: boolean, runtimeOverride?: RuntimeKind, hasPendingQuestion = false,
) {
  const { rpc, bootstrap } = useApp();
  const agentId = session?.agentId ?? agent?.id;
  const runtime = session?.runtime ?? runtimeOverride ?? agent?.runtime;
  const accountId = (session ?? agent)?.codexAccountId;
  const capabilities = runtimeCapabilities(runtime, bootstrap?.runtimes, bootstrap?.codexAccounts, accountId);
  const supported = usesAcpConfigOptions(capabilities);
  const antigravityPreset = usesAntigravityPermissionPreset(capabilities);
  const dshPreset = usesDshPermissionPreset(capabilities);
  const key = [runtime, agentId, workspaceId, todoId, groupId].map((part) => part ?? "").join(":");
  const projectKey = `agenta.acp.default:${runtime}:${agentId}:${workspaceId}`;
  const [response, setResponse] = useState<{ key: string; catalog: NativeCatalog }>();
  const [draft, setDraft] = useState<{ key: string; choices: Preferences; mode?: AcpOptionSelection }>();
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
      const data = event.data as { composer?: { permissionMode?: string | null } } | undefined;
      // A model handoff explicitly resets the previous runtime's mode to null.
      if (data?.composer && Object.hasOwn(data.composer, "permissionMode")) {
        return data.composer.permissionMode ?? undefined;
      }
    }
  }, [events, session?.id, supported]);
  const hasReportedOptions = Boolean(session && reportedOptions?.length);
  // A session that recorded a real ACP mode must never be treated as an old
  // DSH session missing its launch permission.
  const sessionRealMode = Boolean(session?.acpOptions?.some((selection) =>
    selection.configId !== DSH_LAUNCH_PERMISSION && looksLikeOtherMode(selection)));
  const sessionLaunchFullAccess = antigravityPreset && hasAuthorizedLaunchMode(session?.acpOptions);
  const reconnectBlockedReason = nativeReconnectBlockedReason(session, hasPendingQuestion, sessionLaunchFullAccess);
  const dshLaunchPreset = dshPreset
    ? session?.acpOptions?.find((choice) => choice.configId === DSH_LAUNCH_PERMISSION)?.value
    : undefined;
  // Bootstrap runtime metadata paints the mode selector on the first frame;
  // a resolved catalog or live reported options always take precedence.
  const fallbackModeOption = useMemo(() => runtimeModeOptionAsNative(
    permissionModeOptionFromRuntime(runtime, bootstrap?.runtimes, bootstrap?.codexAccounts, accountId),
  ), [accountId, bootstrap?.codexAccounts, bootstrap?.runtimes, runtime]);
  const nativeOptions = useMemo(() => {
    const catalogOptions = catalog?.status === "unavailable" ? undefined : catalog?.options;
    const fallbackOptions = supported && fallbackModeOption ? [fallbackModeOption] : [];
    const modeSourceOptions = catalogOptions ?? fallbackOptions;
    let rawOptions = (hasReportedOptions ? reportedOptions : undefined) ?? catalogOptions ?? fallbackOptions;
    if (!supported) return rawOptions;
    const catalogMode = modeSourceOptions.find((entry) => entry.category === "mode");
    // Some dormant sessions only have model/effort metadata. The fresh catalog
    // supplies possible modes, never evidence of the saved session's current mode.
    if (session && catalogMode && !isDshLaunchPermissionOption(catalogMode) && !rawOptions.some((entry) => entry.category === "mode")) {
      rawOptions = [...rawOptions, { ...catalogMode, currentValue: undefined }];
    }
    // An Agent default only belongs to its own runtime. A cross-runtime draft
    // switched to DSH must not inherit another runtime's saved default.
    const agentDefaultMode = agent && agent.runtime === runtime
      ? effectiveDefaultPermissionMode(agent)
      : undefined;
    if (dshPreset && session) {
      // Never substitute the new-session default for a historical permission.
      // A live ACP selector takes precedence over a launch-only preset.
      const launch = modeSourceOptions.find(isDshLaunchPermissionOption);
      rawOptions = rawOptions.filter((entry) => !isDshLaunchPermissionOption(entry));
      if ((launch || dshLaunchPreset) && !sessionRealMode && !rawOptions.some((entry) => entry.category === "mode")) {
        const choices = launch?.choices.slice() ?? [];
        if (dshLaunchPreset && !choices.some((choice) => choice.value === dshLaunchPreset)) {
          choices.push({ value: dshLaunchPreset, name: dshLaunchPreset, switchScope: "launch_only" });
        }
        rawOptions = [...rawOptions, {
          id: DSH_LAUNCH_PERMISSION, category: "mode", name: "权限",
          choices, currentValue: dshLaunchPreset, locked: true,
          lockedReason: dshLaunchPermissionLockedReason(Boolean(dshLaunchPreset)),
        }];
      }
    }
    return rawOptions.map((option) => {
      if (option.category !== "mode") return option;
      if (dshPreset && isDshLaunchPermissionOption(option)) {
        if (session) return option;
        // The bootstrap option is the runtime default; the Agent default still
        // previews as a new-session selection once the runtime matches.
        const previewMode = agentDefaultMode
          && option.choices.some((choice) => choice.value === agentDefaultMode && !choice.disabled)
          ? agentDefaultMode : undefined;
        return previewMode ? { ...option, currentValue: previewMode } : option;
      }
      let choices = option.choices.map((choice) => ({ ...choice }));
      if (!session) {
        if (antigravityPreset && choices.some((choice) => isProviderUnrestrictedMode(choice.value))) {
          choices = choices.filter((choice) => choice.value !== NATIVE_FULL_ACCESS);
        }
        const previewMode = agentDefaultMode
          && choices.some((choice) => choice.value === agentDefaultMode && !choice.disabled)
          ? agentDefaultMode : undefined;
        if (previewMode) return { ...option, currentValue: previewMode, choices };
        return { ...option, choices };
      }
      const sessionSelectedMode = session.acpOptions?.find((selection) => selection.configId === option.id)?.value;
      // Only a confirmed launch or a matching live selector and catalog may
      // expose the reserved flag. Prefer the provider's own full-access mode.
      const launched = antigravityPreset && (sessionLaunchFullAccess
        || reportedPermissionMode === NATIVE_FULL_ACCESS
        || (!reportedPermissionMode && hasReportedOptions && option.currentValue === NATIVE_FULL_ACCESS));
      const providerUnrestricted = [...choices, ...(catalogMode?.choices ?? [])]
        .some((choice) => isProviderUnrestrictedMode(choice.value));
      const launchAvailable = antigravityPreset
        && option.id === "mode" && catalogMode?.id === "mode"
        && Boolean(catalogMode.choices.some((choice) => choice.value === NATIVE_FULL_ACCESS))
        && !providerUnrestricted;
      if (antigravityPreset) {
        const reportedNativeChoice = choices.find((choice) => choice.value === NATIVE_FULL_ACCESS);
        const catalogNativeChoice = catalogMode?.choices.find((choice) => choice.value === NATIVE_FULL_ACCESS);
        choices = choices.filter((choice) => choice.value !== NATIVE_FULL_ACCESS);
        if (launched || launchAvailable) {
          choices.push(catalogNativeChoice ?? reportedNativeChoice ?? {
            value: NATIVE_FULL_ACCESS, name: "完全访问",
            switchScope: "reconnect_idle", elevated: true,
          });
        }
      }

      const validChoice = (value: string | undefined) => Boolean(value && choices.some((choice) => choice.value === value));
      const reportedCurrent = validChoice(reportedPermissionMode) ? reportedPermissionMode : undefined;
      const reportedOptionCurrent = hasReportedOptions && validChoice(option.currentValue) ? option.currentValue : undefined;
      const sessionCurrent = validChoice(sessionSelectedMode) ? sessionSelectedMode : undefined;
      const currentValue = (launched ? NATIVE_FULL_ACCESS : undefined)
        ?? reportedCurrent
        ?? reportedOptionCurrent
        ?? sessionCurrent;
      if (antigravityPreset && reconnectBlockedReason) {
        choices = choices.map((choice) => (choice.value === NATIVE_FULL_ACCESS) !== launched
          ? { ...choice, disabled: true } : choice);
      }
      return { ...option, currentValue, choices };
    });
  }, [reportedOptions, hasReportedOptions, catalog?.options, catalog?.status, fallbackModeOption, supported, antigravityPreset, dshPreset, session, dshLaunchPreset, reportedPermissionMode, reconnectBlockedReason,
    sessionLaunchFullAccess, sessionRealMode, agent, runtime]);
  const remembered = useMemo(() => {
    return supported && workspaceId && !preferAgentPreset
      ? readChoicePreferences<Preferences>(projectKey) ?? {} : {};
  }, [supported, workspaceId, projectKey, preferAgentPreset]);
  const draftChoices = draft?.key === key ? draft.choices : undefined;
  const explicit = draftChoices ?? remembered;
  const chosenMode = draft?.key === key ? draft.mode : undefined;
  const validChoices = catalog?.modelChoices ?? [];
  const model = !session ? validChoices.some((choice) => choice.id === explicit.model)
    ? explicit.model : catalog?.configuredModelChoiceId || catalog?.modelChoiceId : undefined;
  const selected = session ? (session.acpOptions ?? []) : (explicit.options ?? []);
  const choices = selected.filter(({ configId, value }) => {
    const option = nativeOptions.find((entry) => entry.id === configId);
    if (!option || option.category === "model") return false;
    return option.choices.some((entry) => entry.value === value && !entry.disabled);
  });
  const mode = nativeOptions.find((option) => option.category === "mode");
  // A successful re-probe may withdraw a mode. Never silently replace a
  // deliberate selection with the Agent default on send.
  const invalidDraftMode = !session && chosenMode && !choices.some((item) =>
    item.configId === chosenMode.configId && item.value === chosenMode.value);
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
    || antigravityPreset
    || (events !== undefined && (dshPreset ? !reportedRealMode && !sessionRealMode && !dshLaunchPreset : !reportedOptions?.length)));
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
      setDraft({ key, choices: { model: modelId, options: choices }, mode: chosenMode });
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
      setDraft({ key, choices: { model, options: next },
        mode: option.category === "mode" ? { configId, value } : chosenMode });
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

  return {
    catalog, model, choices, nativeOptions, invalidDraftMode, pending, reconnectBlockedReason, chooseModel, chooseOption,
    resetDraft: () => setDraft(undefined),
    saveProjectDefault: (modelId: string | undefined) => writeChoicePreferences(projectKey, {
      model: modelId, options: choices,
    }),
    clearProjectDefault: () => removeChoicePreferences(projectKey),
  };
}
