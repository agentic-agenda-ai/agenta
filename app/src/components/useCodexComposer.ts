import { useEffect, useRef, useState } from "react";
import type { Agent, CodexPermissionPreset, CodexTurnOptions, ModelInfo, Session } from "../protocol";
import { configuredEffort } from "../lib/model-favorites";
import { useApp } from "../state";
import { readChoicePreferences, removeChoicePreferences, writeChoicePreferences } from "./useAcpConversation";

export function reasoningName(value: string) {
  const labels: Record<string, string> = {
    none: "None",
    minimal: "Minimal",
    low: "Low",
    medium: "Medium",
    high: "High",
    xhigh: "Extra High",
    max: "Max",
    ultra: "Ultra",
  };
  return labels[value] ?? value;
}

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
  const recentKey = `agenta.codex.recent:${agentId}`;
  const projectKey = `agenta.codex.default:${agentId}:${scope}`;
  const draftKey = `${agentId}:${scope}`;
  const [draft, setDraft] = useState<{ key: string; options: CodexTurnOptions }>();
  const [saved, setSaved] = useState<Session>();
  const [saving, setSaving] = useState(false);
  const lock = useRef(false);
  const current = saved && session && saved.id === session.id && saved.updatedAt >= session.updatedAt ? saved : session;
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
  const groupId = session?.groupId ?? permissions.groupId;
  const needsProbe = permissions.discover && !permissions.reported;
  const probeKey = JSON.stringify([sessionId, agentId, scope, groupId, session?.worktreePath, agent?.updatedAt]);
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
