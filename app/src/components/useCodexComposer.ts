import { useEffect, useRef, useState } from "react";
import type { Agent, CodexPermissionPreset, CodexTurnOptions, ModelInfo, Session, SessionEvent } from "../protocol";
import { configuredEffort } from "../lib/model-favorites";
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
): ActiveTurnPermission {
  if (!session || session.runtime !== "codex" || !session.turnId || !events) return { kind: "unknown" };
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

export type PermissionRestartResult = { ok: true } | { ok: false; error?: string };

// The composer unmounts when the user switches conversation tabs. Keep the
// accepted restart request here so returning to the same turn cannot send it
// twice while the native interrupt is still in flight.
const restartRequests = new Map<string, string>();

export function useCodexComposer(session: Session | undefined, agent: Agent | undefined, models: ModelInfo[],
  workspaceId: string | undefined, preferAgentPreset: boolean, permissions: {
    standalone: boolean;
    discover: boolean;
    groupId?: string;
    reported?: CodexPermissionPreset[];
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
  const [restarting, setRestarting] = useState(false);
  const [restartRequestedTurnId, setRestartRequestedTurnId] = useState<string | undefined>(
    () => session && restartRequests.get(session.id) === session.turnId ? session.turnId ?? undefined : undefined,
  );
  const lock = useRef(false);
  const restartLock = useRef(false);
  const current = saved && session && saved.id === session.id && saved.agentId === session.agentId
    && saved.codexAccountId === session.codexAccountId && saved.updatedAt >= session.updatedAt ? saved : session;
  const remembered = !preferAgentPreset && scope ? readChoicePreferences<CodexTurnOptions>(projectKey) : undefined;
  const defaultModel = models.find((model) => model.id === remembered?.model);
  const permissionPreference = !permissions.standalone
    ? (remembered ?? (!preferAgentPreset ? readChoicePreferences<CodexTurnOptions>(recentKey) : undefined))?.permissionMode
    : undefined;
  const rememberedPermission = permissionPreference === "on-request" || permissionPreference === "never"
    ? permissionPreference : undefined;
  const options = (current ? current.codexOptions : draft?.key === draftKey ? draft.options
    : defaultModel ? {
      model: defaultModel.id, fast: defaultModel.codexFast ? remembered?.fast : undefined,
      reasoningEffort: defaultModel.efforts.includes(remembered?.reasoningEffort ?? "") ? remembered?.reasoningEffort : undefined,
      permissionMode: rememberedPermission,
    } : rememberedPermission ? { permissionMode: rememberedPermission } : undefined) ?? {};

  const sessionId = session?.id;

  useEffect(() => {
    if (!session) {
      setRestartRequestedTurnId(undefined);
      return;
    }
    const requested = restartRequests.get(session.id);
    const active = session.status === "running" || session.status === "waiting_approval";
    if (requested && active && requested === session.turnId) {
      setRestartRequestedTurnId(requested);
      return;
    }
    if (requested) restartRequests.delete(session.id);
    setRestartRequestedTurnId(undefined);
  }, [session?.id, session?.status, session?.turnId]);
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

  async function update(next: CodexTurnOptions, permission?: string) {
    if (lock.current) return false;
    if (!session) {
      setDraft({ key: draftKey, options: next });
      if (!permissions.standalone && next.permissionMode) writeChoicePreferences(recentKey, { permissionMode: next.permissionMode });
      return true;
    }
    lock.current = true;
    setSaving(true);
    try {
      const nextSession = permission
        ? (await rpc<{ session: Session }>("session.configurePermissions", { sessionId: session.id, mode: permission })).session
        : await rpc<Session>("session.configureCodex", { sessionId: session.id, options: next });
      setSaved(nextSession);
      if (!permissions.standalone && next.permissionMode) writeChoicePreferences(recentKey, { permissionMode: next.permissionMode });
      return true;
    } catch {
      return false;
    } finally {
      lock.current = false;
      setSaving(false);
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

  function choosePermission(mode: string) {
    if (isCodexPermissionPreset(mode)) {
      return permissionPresets?.includes(mode)
        ? update({ ...options, permissionMode: undefined, permissionPreset: mode }, mode)
        : Promise.resolve(false);
    }
    return update({ ...options, permissionMode: mode, permissionPreset: undefined }, mode);
  }

  async function restartWithPermissions(mode: CodexPermissionPreset): Promise<PermissionRestartResult> {
    const turnId = session?.turnId;
    if (restartLock.current || !session || session.runtime !== "codex" || !session.nativeSessionId?.trim()
      || !turnId || (session.status !== "running" && session.status !== "waiting_approval")) {
      return { ok: false };
    }
    restartLock.current = true;
    setRestarting(true);
    try {
      await rpc<unknown>("session.restartWithPermissions", {
        sessionId: session.id,
        expectedTurnId: turnId,
        mode,
      }, { quiet: true });
      restartRequests.set(session.id, turnId);
      setRestartRequestedTurnId(turnId);
      return { ok: true };
    } catch (error) {
      return { ok: false, error: error instanceof Error && error.message ? error.message : undefined };
    } finally {
      restartLock.current = false;
      setRestarting(false);
    }
  }

  return {
    options, saving, update, chooseModel, choosePermission, permissionPresets,
    restartWithPermissions,
    restartPending: restarting || Boolean(restartRequestedTurnId && restartRequestedTurnId === session?.turnId),
    resetDraft: () => setDraft(undefined),
    saveProjectDefault: (model: string) => writeChoicePreferences(projectKey, {
      ...options, model, planMode: undefined, permissionPreset: undefined,
      ...(permissions.standalone ? { permissionMode: undefined } : {}),
    }),
    clearProjectDefault: () => removeChoicePreferences(projectKey),
  };
}
