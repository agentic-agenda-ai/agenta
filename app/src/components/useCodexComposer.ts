import { useRef, useState } from "react";
import { effortLabel } from "../lib/format";
import { t } from "../lib/i18n";
import type { Agent, CodexTurnOptions, Effort, ModelInfo, Session } from "../protocol";
import { useApp } from "../state";
import { readChoicePreferences, writeChoicePreferences } from "./useAcpConversation";

export function reasoningName(value: string) {
  if (Object.hasOwn(effortLabel, value)) return t(effortLabel[value as Effort]);
  const labels: Record<string, string> = {
    none: "关闭", minimal: "最低", xhigh: "很高", max: "最高", ultra: "超高",
  };
  return t(labels[value] ?? value);
}

export function useCodexComposer(session: Session | undefined, agent: Agent | undefined, models: ModelInfo[], workspaceId?: string) {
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
  const remembered = (scope && readChoicePreferences<CodexTurnOptions>(projectKey))
    || readChoicePreferences<CodexTurnOptions>(recentKey);
  const defaultModel = models.find((model) => model.id === remembered?.model);
  const rememberedPermission = remembered?.permissionMode === "on-request" || remembered?.permissionMode === "never"
    ? remembered.permissionMode : undefined;
  const options = (current ? current.codexOptions : draft?.key === draftKey ? draft.options
    : defaultModel ? {
      model: defaultModel.id, fast: defaultModel.codexFast ? remembered?.fast : undefined,
      reasoningEffort: defaultModel.efforts.includes(remembered?.reasoningEffort ?? "") ? remembered?.reasoningEffort : undefined,
      permissionMode: rememberedPermission,
    } : rememberedPermission ? { permissionMode: rememberedPermission } : undefined) ?? {};

  function remember(next: CodexTurnOptions) {
    const prev = readChoicePreferences<CodexTurnOptions>(recentKey);
    const model = next.model ?? prev?.model;
    const reasoningEffort = next.reasoningEffort ?? prev?.reasoningEffort;
    const fast = next.fast ?? prev?.fast;
    const permissionMode = next.permissionMode ?? prev?.permissionMode;
    writeChoicePreferences(recentKey, { model, reasoningEffort, fast, permissionMode });
  }

  async function update(next: CodexTurnOptions) {
    if (lock.current) return false;
    if (!session) {
      setDraft({ key: draftKey, options: next });
      if (next.model || next.reasoningEffort || next.fast !== undefined || next.permissionMode) remember(next);
      return true;
    }
    lock.current = true;
    setSaving(true);
    try {
      setSaved(await rpc<Session>("session.configureCodex", { sessionId: session.id, options: next }));
      if (next.model || next.reasoningEffort || next.fast !== undefined || next.permissionMode) remember(next);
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
    const effort = options.reasoningEffort ?? (session ?? agent)?.effort;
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

  return {
    options, saving, update, chooseModel,
    saveProjectDefault: (model: string) => writeChoicePreferences(projectKey, { ...options, model, planMode: undefined }),
  };
}
