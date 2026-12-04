import { t } from "../lib/i18n";
import { useEffect, useMemo, useState } from "react";
import type { Effort, RuntimeInfo, RuntimeKind } from "../protocol";
import { effortLabel, runtimeLabel } from "../lib/format";
import { useApp } from "../state";
import { ChoiceSelect } from "./ChoiceControls";

const effortOptions: Effort[] = ["low", "medium", "high"];

export function Onboarding() {
  const { bootstrap, rpc, refresh } = useApp();
  const runtimes = bootstrap?.runtimes ?? [];
  const ready = useMemo(
    () => runtimes.filter((runtime) => runtime.available && runtime.adapterReady),
    [runtimes],
  );
  const [kind, setKind] = useState<RuntimeKind>("codex");
  const [model, setModel] = useState("");
  const [effort, setEffort] = useState<Effort>("medium");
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
    setModel(preferred?.id ?? "");
  }, [selected]);

  const canSubmit = Boolean(selected?.available && selected?.adapterReady && model);

  async function submit() {
    if (!canSubmit || submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      await rpc("app.completeOnboarding", {
        runtime: kind,
        model,
        effort,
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
      <div className="onboarding-sheet">
        <div className="steps">
          <i className="on" />
          <i />
        </div>
        <div className="onboarding-head">
          <h1>{t("欢迎使用 Agenta")}</h1>
          <p>{t("先配一个默认 Agent，它会帮你对话、分拣 Todo、干活。其他的以后再配。")}</p>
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
            {selected ? (
              <div
                className="step-sub"
                style={{ marginTop: 6, overflowWrap: "anywhere" }}
                title={selected.detail}
              >
                {selected.kind === "fake" ? t("本地演示，不消耗 token") : selected.path || selected.detail}
              </div>
            ) : null}
            {ready.length === 0 ? (
              <div className="what-box" style={{ marginTop: 8, color: "var(--text-warning)" }}>
                {t("没有可用的运行时。请安装并登录 Codex，或先使用 Fake 运行时体验。")}
              </div>
            ) : null}
          </div>

          <div className="row-2">
            <div>
              <div className="field-label" id="onboarding-model-label">{t("模型")}</div>
              {selected && selected.models.length > 0 ? (
                <ChoiceSelect
                  aria-labelledby="onboarding-model-label"
                  value={model}
                  options={selected.models.map((entry) => ({ value: entry.id, label: entry.name }))}
                  onChange={setModel}
                />
              ) : (
                <input
                  aria-labelledby="onboarding-model-label"
                  className="text-input"
                  value={model}
                  onChange={(event) => setModel(event.target.value)}
                  placeholder={t("模型 ID")}
                />
              )}
            </div>
            <div>
              <div className="field-label" id="onboarding-effort-label">{t("思考强度")}</div>
              <ChoiceSelect
                aria-labelledby="onboarding-effort-label"
                value={effort}
                options={effortOptions.map((value) => ({ value, label: t(effortLabel[value]) }))}
                onChange={setEffort}
              />
            </div>
          </div>

          <div>
            <div className="field-label">{t("默认工作目录（可选）")}</div>
            <div style={{ display: "flex", gap: 8 }}>
              <input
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
            <div className="field-label">{t("Agent 名称")}</div>
            <input
              className="text-input"
              value={agentName}
              onChange={(event) => setAgentName(event.target.value)}
              placeholder={t("助手")}
            />
          </div>

          <div className="what-box">
            {t("完成后会自动创建：")}
            <br />· <b>Agent「{agentName || t("助手")}」</b>{t("：使用") + " "} {runtimeLabel[kind]} · {model || t("模型")}
            <br />· <b>{t("小组「默认组」")}</b>：{agentName || t("助手")} {" " + t("当组长")}
            <br />· <b>{t("路由")}</b>{t("：由") + " "} {agentName || t("助手")} {" " + t("负责分拣")}
            <br />
            <span style={{ color: "var(--muted)" }}>
              {t("之后可以在 设置 › Agent / 小组 / 路由 里分别改")}
            </span>
          </div>

          {error ? (
            <div className="what-box" style={{ color: "var(--text-danger)" }}>
              {error}
            </div>
          ) : null}
        </div>
        <div className="onboarding-foot">
          <span className="hint">{t("也可以从模板开始 ›")}</span>
          <button
            className="primary-button"
            disabled={!canSubmit || submitting}
            onClick={submit}
          >
            {submitting ? t("正在创建…") : t("开始使用")}
          </button>
        </div>
      </div>
    </div>
  );
}
