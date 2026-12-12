import { t } from "../lib/i18n";
import { useEffect, useMemo, useState } from "react";
import type { RuntimeInfo, RuntimeKind } from "../protocol";
import { effortBucket, formatEffortLabel, runtimeLabel } from "../lib/format";
import { useApp } from "../state";
import { ChoiceSelect } from "./ChoiceControls";
import { AgentaWordmark } from "./Brand";

import { ModelSelect } from "./ModelControls";
import { pickEffortForModel } from "../lib/model-favorites";

export function Onboarding() {
  const { bootstrap, rpc, refresh } = useApp();
  const runtimes = bootstrap?.runtimes ?? [];
  const ready = useMemo(
    () => runtimes.filter((runtime) => runtime.available && runtime.adapterReady),
    [runtimes],
  );
  const [kind, setKind] = useState<RuntimeKind>("codex");
  const [model, setModel] = useState("");
  const [effort, setEffort] = useState("medium");
  const [workingDir, setWorkingDir] = useState("");
  const [agentName, setAgentName] = useState(t("助手"));
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const selected = runtimes.find((runtime) => runtime.kind === kind);

  useEffect(() => {
    if (ready.length === 0) return;
    if (!ready.some((runtime) => runtime.kind === kind)) {
      setKind(ready[0].kind);
    }
  }, [kind, ready]);

  useEffect(() => {
    if (!selected) return;
    const preferred =
      selected.models.find((entry) => entry.isDefault) ?? selected.models[0];
    setModel((previous) => selected.models.some((m) => m.id === previous) ? previous : preferred?.id ?? "");
  }, [selected]);

  const selectedModel = selected?.models.find((m) => m.id === model);
  const effortOptions = selectedModel?.efforts.length ? selectedModel.efforts : ["low", "medium", "high"];
  const activeEffort = pickEffortForModel(selectedModel, effort) ?? (effortOptions.includes(effort) ? effort : "medium");
  const canSubmit = Boolean(selected?.available && selected?.adapterReady && model.trim());

  async function submit() {
    if (!canSubmit || submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      await rpc("app.completeOnboarding", {
        runtime: kind,
        model: model.trim(),
        effort: effortBucket(activeEffort),
        reasoningEffort: activeEffort,
        workingDir: workingDir.trim() || null,
        agentName: agentName.trim() || t("助手"),
      });
      await refresh();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setSubmitting(false);
    }
  }

  async function pickDirectory() {
    const directory = await window.agenta?.pickDirectory?.();
    if (directory) setWorkingDir(directory);
  }

  function runtimeStatus(runtime: RuntimeInfo) {
    if (!runtime.available) return t("未安装");
    if (!runtime.adapterReady) return t("待接入");
    if (runtime.kind === "fake") return t("可用");
    return runtime.loggedIn ? t("已登录") : t("未登录");
  }

  return (
    <div className="overlay">
      <form className="onboarding-sheet" aria-labelledby="onboarding-title" onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}>
        <div className="onboarding-head">
          <AgentaWordmark className="brand" />
          <h1 id="onboarding-title">{t("欢迎使用 Agenta")}</h1>
          <p>{t("选择默认 Agent 的运行时和模型。")}</p>
        </div>
        <div className="onboarding-body">
          <div>
            <div className="field-label" id="onboarding-runtime-label">{t("运行时（已自动检测本机）")}</div>
            <ChoiceSelect
              aria-labelledby="onboarding-runtime-label"
              value={kind}
              options={runtimes.map((runtime) => ({
                value: runtime.kind,
                label: `${runtimeLabel[runtime.kind]} · ${runtimeStatus(runtime)}`,
                disabled: !runtime.available || !runtime.adapterReady,
              }))}
              onChange={setKind}
            />
            {selected?.kind === "fake" ? <p className="settings-row-meta">{t("本地演示，不消耗 token")}</p> : null}
            {ready.length === 0 ? (
              <div className="what-box" style={{ marginTop: 8, color: "var(--text-warning)" }}>
                {t("没有可用的运行时。请安装并登录 Codex，或先使用 Fake 运行时体验。")}
              </div>
            ) : null}
          </div>

          <div className="form-row-2">
            <div>
              <div className="field-label" id="onboarding-model-label">{t("模型")}</div>
              <ModelSelect labelId="onboarding-model-label" runtime={selected} value={model}
                onChange={setModel} disabled={submitting} />
            </div>
            <div>
              <div className="field-label" id="onboarding-effort-label">{t("思考强度")}</div>
              <ChoiceSelect
                aria-labelledby="onboarding-effort-label"
                value={activeEffort}
                options={effortOptions.map((value) => ({ value, label: formatEffortLabel(value) }))}
                onChange={setEffort}
              />
            </div>
          </div>

          <div>
            <label className="field-label" htmlFor="onboarding-directory">{t("默认工作目录（可选）")}</label>
            <div className="onboarding-directory">
              <input
                id="onboarding-directory"
                className="text-input"
                value={workingDir}
                onChange={(event) => setWorkingDir(event.target.value)}
                placeholder="~/Documents/projects/..."
              />
              {window.agenta?.pickDirectory && (
                <button className="ghost-button" onClick={pickDirectory} type="button">{t("选择…")}</button>
              )}
            </div>
          </div>

          <div>
            <label className="field-label" htmlFor="onboarding-agent-name">{t("Agent 名称")}</label>
            <input
              id="onboarding-agent-name"
              className="text-input"
              value={agentName}
              onChange={(event) => setAgentName(event.target.value)}
              placeholder={t("助手")}
            />
          </div>

          {error ? (
            <div className="what-box onboarding-error" role="alert">
              {error}
            </div>
          ) : null}
        </div>
        <div className="onboarding-foot">
          <span className="hint">{t("之后可在设置中调整。")}</span>
          <button
            type="submit"
            className="primary-button"
            disabled={!canSubmit || submitting}
          >
            {submitting ? t("正在创建…") : t("开始使用")}
          </button>
        </div>
      </form>
    </div>
  );
}
