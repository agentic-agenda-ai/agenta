import { useRef, useState } from "react";
import { effortLabel } from "../lib/format";
import { t } from "../lib/i18n";
import type { Agent, CodexTurnOptions, Effort, ModelInfo, Session } from "../protocol";
import { useApp } from "../state";

export function reasoningName(value: string) {
  if (Object.hasOwn(effortLabel, value)) return t(effortLabel[value as Effort]);
  const labels: Record<string, string> = {
    none: "关闭", minimal: "最低", xhigh: "很高", max: "最高", ultra: "超高",
  };
  return t(labels[value] ?? value);
}

export function useCodexComposer(session: Session | undefined, agent: Agent | undefined, models: ModelInfo[]) {
  const { rpc } = useApp();
  const [draft, setDraft] = useState<{ agentId: string | undefined; options: CodexTurnOptions }>();
  const [saved, setSaved] = useState<Session>();
  const [saving, setSaving] = useState(false);
  const lock = useRef(false);
  const current = saved && session && saved.id === session.id && saved.updatedAt >= session.updatedAt ? saved : session;
  const options = (current ? current.codexOptions : draft?.agentId === agent?.id ? draft?.options : null) ?? {};

  async function update(next: CodexTurnOptions) {
    if (lock.current) return false;
    if (!session) {
      setDraft({ agentId: agent?.id, options: next });
      return true;
    }
    lock.current = true;
    setSaving(true);
    try {
      setSaved(await rpc<Session>("session.configureCodex", { sessionId: session.id, options: next }));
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

  return { options, saving, update, chooseModel };
}
