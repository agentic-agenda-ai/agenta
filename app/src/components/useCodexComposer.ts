import { useEffect, useRef, useState } from "react";
import type { Agent, CodexPermissionPreset, CodexTurnOptions, ModelInfo, RuntimeCapabilities, Session, SessionEvent } from "../protocol";
import { configuredEffort } from "../lib/model-favorites";
import { runtimeCapabilities, usesNativeTurnOptions } from "../lib/runtimeCapabilities";
import { useApp } from "../state";
import { readChoicePreferences, removeChoicePreferences, writeChoicePreferences } from "./useAcpConversation";

export { formatEffortLabel as reasoningName } from "../lib/format";

export const codexPermissionLabels: Record<CodexPermissionPreset, string> = {
  "ask-for-approval": "需审批",
  "auto-accept-edits": "自动接受编辑",
  "approve-for-me": "自动",
  "full-access": "完全访问",
  "read-only": "只读模式",
};

export function isCodexPermissionPreset(value: unknown): value is CodexPermissionPreset {
  return typeof value === "string" && Object.hasOwn(codexPermissionLabels, value);
}

/**
 * The preset a running turn actually started with. Older transcripts and
 * fixtures do not carry `activePermissionPreset`, so callers must treat
 * `unknown` as "keep the previous display" instead of guessing from the
 * legacy approval policy. In particular, `never` is shared by full access
 * and read-only and must never be promoted to full access on its own.
 */
export type ActiveTurnPermission =
  | { kind: "preset"; preset: CodexPermissionPreset }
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
    return isCodexPermissionPreset(value) ? { kind: "preset", preset: value } : { kind: "unknown" };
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
    reported?: CodexPermissionPreset[];
    reportedModes?: string[];
    capabilities?: RuntimeCapabilities;
  }) {
  const { rpc } = useApp();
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

  useEffect(() => {
    requestSeq.current += 1;
    lock.current = false;
    setSaving(false);
  }, [sessionId]);
  const groupId = session?.groupId ?? permissions.groupId;
  const needsProbe = permissions.discover && !permissions.reported;
  const probeKey = JSON.stringify([sessionId, agentKey, scope, groupId, session?.worktreePath, agent?.updatedAt]);
  const [catalog, setCatalog] = useState<{ key: string; presets: CodexPermissionPreset[] }>();
  // An empty response is a resolved catalog. Until then the composer can show the current mode.
  const permissionPresets = permissions.reported ?? (catalog?.key === probeKey ? catalog.presets : undefined);

  useEffect(() => {
    if (!needsProbe || !agentId || catalog?.key === probeKey) return;
    let live = true;
    void rpc<unknown>("runtime.codexPermissionPresets", {
      sessionId, agentId, groupId, workspaceId: scope,
      temporaryWorkspace: !sessionId && !scope,
    }, { quiet: true }).then((value) => {
      if (live) setCatalog({ key: probeKey, presets: Array.isArray(value) ? value.filter(isCodexPermissionPreset) : [] });
    }).catch(() => {
      if (live) setCatalog({ key: probeKey, presets: [] });
    });
    return () => { live = false; };
  }, [agentId, catalog?.key, groupId, needsProbe, probeKey, rpc, scope, sessionId]);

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
    if (isCodexPermissionPreset(mode) && !permissionPresets?.includes(mode)) return { ok: false, saved: false };
    const next: CodexTurnOptions = isCodexPermissionPreset(mode)
      ? { ...options, permissionMode: undefined, permissionPreset: mode }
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
      request.restartTurn && isCodexPermissionPreset(mode)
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
    options, saving, update, chooseModel, choosePermission, permissionPresets,
    resetDraft: () => setDraft(undefined),
    saveProjectDefault: (model: string) => writeChoicePreferences(projectKey, {
      ...options, model, planMode: undefined, permissionPreset: undefined,
      ...(permissions.standalone ? { permissionMode: undefined } : {}),
    }),
    clearProjectDefault: () => removeChoicePreferences(projectKey),
  };
}
