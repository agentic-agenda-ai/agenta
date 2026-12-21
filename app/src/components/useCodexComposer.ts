import { useEffect, useMemo, useRef, useState } from "react";
import type { Agent, CodexPermissionPreset, CodexTurnOptions, ModelInfo, RuntimeCapabilities, RuntimeKind, Session, SessionEvent } from "../protocol";
import { configuredEffort } from "../lib/model-favorites";
import { effectiveDefaultPermissionMode } from "../lib/permissionDefaults";
import { permissionChoiceElevated, permissionSwitchScope } from "../lib/permissionModes";
import { permissionModeChoicesFromRuntime } from "../lib/runtimeModeOption";
import { runtimeCapabilities, usesNativeTurnOptions } from "../lib/runtimeCapabilities";
import { useApp } from "../state";
import type { NativeModeChoice } from "../lib/antigravityPermissions";
import { readChoicePreferences, removeChoicePreferences, writeChoicePreferences, type NativeCatalog } from "./useAcpConversation";

export { formatEffortLabel as reasoningName } from "../lib/format";

export const codexPermissionLabels: Record<CodexPermissionPreset, string> = {
  "ask-for-approval": "需审批",
  "auto-accept-edits": "自动接受编辑",
  "approve-for-me": "自动",
  "full-access": "完全访问",
  "read-only": "只读模式",
};

export const codexPermissionDescriptions: Record<CodexPermissionPreset, string> = {
  "ask-for-approval": "执行命令和修改文件前询问。",
  "auto-accept-edits": "自动批准编辑，其他操作前询问。",
  "approve-for-me": "支持此模式的提供方会自动批准常规操作，其他提供方仍会询问。",
  "full-access": "允许执行命令和编辑，无需确认。",
  "read-only": "使用只读沙箱，禁止修改文件或请求额外权限。",
};

export function isCodexPermissionPreset(value: unknown): value is CodexPermissionPreset {
  return typeof value === "string" && Object.hasOwn(codexPermissionLabels, value);
}

export function codexPermissionChoice(value: string): NativeModeChoice {
  if (isCodexPermissionPreset(value)) {
    return {
      value,
      name: codexPermissionLabels[value],
      description: codexPermissionDescriptions[value],
      switchScope: "hot",
      elevated: value === "full-access",
    };
  }
  return {
    value,
    name: value,
    switchScope: "hot",
    elevated: permissionChoiceElevated({ value }),
  };
}

function mergePermissionChoices(
  values: readonly string[],
  catalogChoices?: readonly NativeModeChoice[],
): NativeModeChoice[] {
  const byValue = new Map((catalogChoices ?? []).map((choice) => [choice.value, choice]));
  return values.map((value) => byValue.get(value) ?? codexPermissionChoice(value));
}

/**
 * The preset a running turn actually started with. Older transcripts and
 * fixtures do not carry `activePermissionPreset`, so callers must treat
 * `unknown` as "keep the previous display" instead of guessing from the
 * legacy approval policy. In particular, `never` is shared by full access
 * and read-only and must never be promoted to full access on its own.
 */
export type ActiveTurnPermission =
  | { kind: "preset"; preset: string }
  | { kind: "default" }
  | { kind: "unknown" };

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

export function activeTurnPermissionPreset(
  session: Pick<Session, "id" | "runtime" | "turnId"> | undefined,
  events: readonly SessionEvent[] | undefined,
  capabilities?: RuntimeCapabilities,
): ActiveTurnPermission {
  if (!session || !usesNativeTurnOptions(capabilities ?? runtimeCapabilities(session.runtime)) || !session.turnId || !events) {
    return { kind: "unknown" };
  }
  for (let index = events.length - 1; index >= 0; index--) {
    const event = events[index];
    if (event.sessionId !== session.id || event.kind !== "turn_started") continue;
    const data = asRecord(event.data);
    const turn = asRecord(data?.turn);
    const turnId = typeof turn?.id === "string"
      ? turn.id
      : typeof data?.turnId === "string" ? data.turnId : undefined;
    if (turnId !== session.turnId) continue;
    if (!data || !Object.hasOwn(data, "activePermissionPreset")) return { kind: "unknown" };
    const value = data.activePermissionPreset;
    if (value === null) return { kind: "default" };
    return typeof value === "string" && value.trim()
      ? { kind: "preset", preset: value.trim() }
      : { kind: "unknown" };
  }
  return { kind: "unknown" };
}

export type PermissionChangeResult = {
  ok: boolean;
  saved?: boolean;
  restarted?: boolean;
  error?: string;
  stale?: boolean;
};

export function useCodexComposer(session: Session | undefined, agent: Agent | undefined, models: ModelInfo[],
  workspaceId: string | undefined, preferAgentPreset: boolean, permissions: {
    standalone: boolean;
    discover: boolean;
    groupId?: string;
    todoId?: string;
    runtime?: RuntimeKind;
    temporaryWorkspace?: boolean;
    reported?: string[];
    reportedChoices?: NativeModeChoice[];
    reportedModes?: string[];
    capabilities?: RuntimeCapabilities;
  }) {
  const { rpc, bootstrap } = useApp();
  const scope = session?.workspaceId ?? workspaceId;
  const agentId = session?.agentId ?? agent?.id;
  const accountId = (session ?? agent)?.codexAccountId;
  const agentKey = accountId ? `${agentId}:${accountId}` : agentId;
  const recentKey = `agenta.codex.recent:${agentKey}`;
  const projectKey = `agenta.codex.default:${agentKey}:${scope}`;
  const draftKey = `${agentKey}:${scope}`;
  const [draft, setDraft] = useState<{ key: string; options: CodexTurnOptions }>();
  const [saved, setSaved] = useState<Session>();
  const [saving, setSaving] = useState(false);
  const lock = useRef(false);
  const requestSeq = useRef(0);
  const sessionIdRef = useRef(session?.id);
  sessionIdRef.current = session?.id;
  const current = saved && session && saved.id === session.id && saved.agentId === session.agentId
    && saved.codexAccountId === session.codexAccountId && saved.updatedAt >= session.updatedAt ? saved : session;
  const remembered = !preferAgentPreset && scope ? readChoicePreferences<CodexTurnOptions>(projectKey) : undefined;
  const defaultModel = models.find((model) => model.id === remembered?.model);
  const permissionPreference = !permissions.standalone
    ? (remembered ?? (!preferAgentPreset ? readChoicePreferences<CodexTurnOptions>(recentKey) : undefined))?.permissionMode
    : undefined;
  const rememberedPermission = (permissionPreference === "on-request" || permissionPreference === "never")
    && permissions.reportedModes?.includes(permissionPreference) ? permissionPreference : undefined;
  const options = (current ? current.codexOptions : draft?.key === draftKey ? draft.options
    : defaultModel ? {
      model: defaultModel.id, fast: defaultModel.codexFast ? remembered?.fast : undefined,
      reasoningEffort: defaultModel.efforts.includes(remembered?.reasoningEffort ?? "") ? remembered?.reasoningEffort : undefined,
      permissionMode: rememberedPermission,
    } : rememberedPermission ? { permissionMode: rememberedPermission } : undefined) ?? {};

  const sessionId = session?.id;
  const effectiveRuntime = session?.runtime ?? permissions.runtime ?? agent?.runtime;
  const agentDefaultPermission = !session && agent && effectiveRuntime === agent.runtime
    ? effectiveDefaultPermissionMode(agent)
    : undefined;
  // Bootstrap runtime metadata paints draft permission choices immediately
  // while the unified catalog probe is still pending.
  const runtimePermissionChoices = useMemo(() => permissionModeChoicesFromRuntime(
    effectiveRuntime, bootstrap?.runtimes, bootstrap?.codexAccounts, accountId, "hot",
  ), [accountId, bootstrap?.codexAccounts, bootstrap?.runtimes, effectiveRuntime]);
  const fallbackPermissionChoices = runtimePermissionChoices.length ? runtimePermissionChoices : undefined;

  useEffect(() => {
    requestSeq.current += 1;
    lock.current = false;
    setSaving(false);
  }, [sessionId]);
  const groupId = session?.groupId ?? permissions.groupId;
  const reportedChoices = permissions.reportedChoices?.length ? permissions.reportedChoices : undefined;
  const needsProbe = permissions.discover && permissions.reported === undefined && !reportedChoices;
  const probeKey = JSON.stringify([
    sessionId, agentKey, scope, groupId, session?.worktreePath, agent?.updatedAt,
    permissions.todoId ?? null, effectiveRuntime ?? null,
  ]);
  const [catalogProbe, setCatalogProbe] = useState<{
    key: string;
    supported: boolean;
    failed?: boolean;
    choices: NativeModeChoice[];
  }>();
  const [rpcProbe, setRpcProbe] = useState<{ key: string; presets: CodexPermissionPreset[]; failed?: boolean }>();

  // Drafts probe the unified catalog once: it carries per-choice metadata
  // (description, switchScope, elevated) and open preset values. Existing
  // sessions must not probe the catalog because it cannot target the session's
  // bound Codex account; they use reported choices or the session-scoped RPC.
  useEffect(() => {
    if (session || !needsProbe || !agentId || catalogProbe?.key === probeKey) return;
    let live = true;
    void rpc<NativeCatalog>("runtime.conversationCatalog", {
      agentId, todoId: permissions.todoId ?? null, groupId: groupId ?? null,
      workspaceId: scope ?? null,
      temporaryWorkspace: permissions.temporaryWorkspace ?? (!sessionId && !scope),
      runtimeOverride: effectiveRuntime && effectiveRuntime !== agent?.runtime ? effectiveRuntime : null,
      includeCommands: false,
    }, { quiet: true }).then((value) => {
      if (!live) return;
      const mode = Array.isArray(value?.options)
        ? value.options.find((option) => option.category === "mode" && option.id === "permission_preset")
        : undefined;
      if (!mode) {
        setCatalogProbe({ key: probeKey, supported: false, choices: [], failed: value?.status === "unavailable" });
        return;
      }
      // An explicit empty choice list is a native answer and must not fall
      // back to the legacy RPC.
      const choices = (Array.isArray(mode.choices) ? mode.choices : []).flatMap((choice) => {
        if (typeof choice?.value !== "string" || !choice.value.trim()) return [];
        return [{
          value: choice.value,
          name: typeof choice.name === "string" ? choice.name : undefined,
          description: typeof choice.description === "string" ? choice.description : undefined,
          disabled: choice.disabled === true,
          switchScope: permissionSwitchScope(choice, "hot"),
          elevated: permissionChoiceElevated(choice),
        }];
      });
      setCatalogProbe({ key: probeKey, supported: true, choices });
    }).catch(() => {
      if (live) setCatalogProbe({ key: probeKey, supported: false, choices: [] });
    });
    return () => { live = false; };
  }, [agent?.runtime, agentId, catalogProbe?.key, effectiveRuntime, groupId, needsProbe, permissions.todoId, permissions.temporaryWorkspace, probeKey, rpc, scope, session, sessionId]);

  const catalogSettled = !session && catalogProbe?.key === probeKey ? catalogProbe : undefined;
  const legacyFallback = !session && catalogProbe?.key === probeKey && !catalogProbe.supported;
  const shouldProbeLegacy = needsProbe && agentId && (session ? true : legacyFallback);

  // Older daemons do not report a Codex permission_preset catalog option; the
  // legacy RPC is also the session-scoped probe that honors the session's
  // bound Codex account.
  useEffect(() => {
    if (!shouldProbeLegacy || rpcProbe?.key === probeKey) return;
    let live = true;
    // Existing sessions are session-scoped so the daemon honors the account
    // bound at session creation instead of the Agent's current account.
    const legacyParams = sessionId
      ? { sessionId }
      : {
          agentId, groupId, workspaceId: scope,
          temporaryWorkspace: permissions.temporaryWorkspace ?? (!scope),
        };
    void rpc<unknown>("runtime.codexPermissionPresets", legacyParams, { quiet: true }).then((value) => {
      if (live) setRpcProbe({ key: probeKey, presets: Array.isArray(value) ? value.filter(isCodexPermissionPreset) : [] });
    }).catch(() => {
      if (live) setRpcProbe({ key: probeKey, presets: [], failed: true });
    });
    return () => { live = false; };
  }, [agentId, catalogProbe?.key, catalogProbe?.supported, groupId, needsProbe, permissions.temporaryWorkspace, probeKey, rpc, rpcProbe?.key, scope, sessionId, shouldProbeLegacy]);

  const rpcReady = rpcProbe?.key === probeKey ? rpcProbe : undefined;
  const permissionChoices = useMemo(() => {
    if (reportedChoices) return reportedChoices;
    if (permissions.reported !== undefined) return mergePermissionChoices(permissions.reported, undefined);
    if (session && (session.status === "archived" || session.id.endsWith("-space-worker"))) return [];
    if (!session) {
      if (catalogSettled?.failed && fallbackPermissionChoices) return fallbackPermissionChoices;
      if (catalogSettled?.supported) return catalogSettled.choices;
      if (catalogSettled && rpcReady) {
        if (rpcReady.failed) return fallbackPermissionChoices ?? [];
        return mergePermissionChoices(rpcReady.presets, undefined);
      }
      return fallbackPermissionChoices;
    }
    if (!rpcReady || rpcReady.failed) return fallbackPermissionChoices;
    return mergePermissionChoices(rpcReady.presets, undefined);
  }, [reportedChoices, permissions.reported, session, catalogSettled, rpcReady, fallbackPermissionChoices]);
  const permissionPresets = permissionChoices?.map((choice) => choice.value);
  const defaultPermissionPreset = useMemo(() => {
    if (session || !agentDefaultPermission) return undefined;
    return permissionChoices?.some((choice) => choice.value === agentDefaultPermission && !choice.disabled)
      ? agentDefaultPermission : undefined;
  }, [session, agentDefaultPermission, permissionChoices]);

  async function update(next: CodexTurnOptions) {
    if (lock.current) return false;
    if (!session) {
      setDraft({ key: draftKey, options: next });
      if (!permissions.standalone && next.permissionMode) writeChoicePreferences(recentKey, { permissionMode: next.permissionMode });
      return true;
    }
    const target = session;
    const token = ++requestSeq.current;
    lock.current = true;
    setSaving(true);
    try {
      const nextSession = await rpc<Session>("session.configureCodex", { sessionId: target.id, options: next });
      if (requestSeq.current !== token || sessionIdRef.current !== target.id) return false;
      setSaved(nextSession);
      if (!permissions.standalone && next.permissionMode) writeChoicePreferences(recentKey, { permissionMode: next.permissionMode });
      return true;
    } catch {
      return false;
    } finally {
      if (requestSeq.current === token) {
        lock.current = false;
        setSaving(false);
      }
    }
  }

  function chooseModel(modelId: string) {
    const model = models.find((item) => item.id === modelId);
    if (!model) return;
    const effort = options.reasoningEffort ?? configuredEffort(session ?? agent);
    const reasoningEffort = effort && model.efforts.includes(effort)
      ? effort
      : model.defaultEffort ?? model.efforts[0];
    void update({
      ...options,
      model: model.id,
      reasoningEffort,
      fast: model.codexFast ? options.fast : false,
    });
  }

  async function choosePermission(mode: string, request: {
    restartTurn?: boolean;
  } = {}): Promise<PermissionChangeResult> {
    if (lock.current) return { ok: false, saved: false, stale: true };
    if (!mode.trim()) return { ok: false, saved: false };
    const allowedValues = permissionPresets;
    const isPreset = Boolean(allowedValues?.includes(mode)) || isCodexPermissionPreset(mode);
    if (isPreset && !allowedValues?.includes(mode)) return { ok: false, saved: false };
    const next: CodexTurnOptions = isPreset
      ? { ...options, permissionMode: undefined, permissionPreset: mode as CodexPermissionPreset }
      : { ...options, permissionMode: mode, permissionPreset: undefined };
    if (!session) {
      setDraft({ key: draftKey, options: next });
      if (!permissions.standalone && next.permissionMode) writeChoicePreferences(recentKey, { permissionMode: next.permissionMode });
      return { ok: true, saved: true, restarted: false };
    }
    const target = session;
    const expectedTurnId = target.turnId?.trim() || undefined;
    const capabilities = permissions.capabilities ?? runtimeCapabilities(target.runtime);
    const restartTurn = Boolean(
      request.restartTurn && isPreset
      && usesNativeTurnOptions(capabilities) && target.nativeSessionId?.trim() && expectedTurnId
      && (target.status === "running" || target.status === "waiting_approval"),
    );
    const token = ++requestSeq.current;
    lock.current = true;
    setSaving(true);
    let configured = false;
    try {
      const response = await rpc<{ session: Session }>("session.configurePermissions", {
        sessionId: target.id,
        mode,
      }, { quiet: true });
      configured = true;
      const live = requestSeq.current === token && sessionIdRef.current === target.id;
      if (live) {
        setSaved(response.session);
        if (!permissions.standalone && next.permissionMode) writeChoicePreferences(recentKey, { permissionMode: next.permissionMode });
      }
      if (restartTurn && expectedTurnId) {
        await rpc<unknown>("session.restartWithPermissions", {
          sessionId: target.id,
          expectedTurnId,
          mode,
        }, { quiet: true });
      }
      if (!live || requestSeq.current !== token || sessionIdRef.current !== target.id) {
        return { ok: false, saved: true, stale: true };
      }
      return { ok: true, saved: true, restarted: restartTurn };
    } catch (error) {
      const stale = requestSeq.current !== token || sessionIdRef.current !== target.id;
      return {
        ok: false,
        saved: configured,
        stale: stale || undefined,
        error: stale || !(error instanceof Error) || !error.message ? undefined : error.message,
      };
    } finally {
      if (requestSeq.current === token) {
        lock.current = false;
        setSaving(false);
      }
    }
  }

  return {
    options, saving, update, chooseModel, choosePermission, permissionPresets, permissionChoices,
    defaultPermissionPreset,
    resetDraft: () => setDraft(undefined),
    saveProjectDefault: (model: string) => writeChoicePreferences(projectKey, {
      ...options, model, planMode: undefined, permissionPreset: undefined,
      ...(permissions.standalone ? { permissionMode: undefined } : {}),
    }),
    clearProjectDefault: () => removeChoicePreferences(projectKey),
  };
}
