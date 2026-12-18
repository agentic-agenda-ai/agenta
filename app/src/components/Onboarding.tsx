import { t } from "../lib/i18n";
import { useEffect, useMemo, useState } from "react";
import { CopyIcon, RefreshCwIcon } from "lucide-react";
import type { RuntimeInfo, RuntimeKind, UpdateSettingsParams } from "../protocol";
import { effortBucket, formatEffortLabel, runtimeLabel, runtimeStatusLabel } from "../lib/format";
import { copyTextWithFeedback } from "../lib/clipboard";
import { useApp } from "../state";
import { ChoiceSelect } from "./ChoiceControls";
import { AgentaWordmark } from "./Brand";

import { ModelSelect } from "./ModelControls";
import { pickEffortForModel, RUNTIME_ORDER } from "../lib/model-favorites";
import { RuntimeAccess, useRuntimeAuth } from "./RuntimeAccess";
import { SettingsDisclosure } from "./SettingsPage";

function pickDefaultRuntime(runtimes: RuntimeInfo[]): RuntimeInfo | undefined {
  // Fake is a development aid. Keep the formal onboarding path on real runtimes
  // and only fall back to Fake when it is the only runtime available.
  const real = runtimes.filter((runtime) => runtime.kind !== "fake");
  const candidates = real.length ? real : runtimes;
  return (
    candidates.find((runtime) => runtime.available && runtime.adapterReady && runtime.loggedIn) ??
    candidates.find((runtime) => runtime.available && runtime.adapterReady) ??
    candidates[0]
  );
}

export function Onboarding() {
  const { bootstrap, rpc, refresh, toast } = useApp();
  const runtimes = useMemo(
    () => [...(bootstrap?.runtimes ?? [])].sort(
      (a, b) => RUNTIME_ORDER.indexOf(a.kind) - RUNTIME_ORDER.indexOf(b.kind),
    ),
    [bootstrap?.runtimes],
  );
  const ready = useMemo(
    () => runtimes.filter((runtime) => runtime.available && runtime.adapterReady && runtime.loggedIn),
    [runtimes],
  );
  const auth = useRuntimeAuth();
  const [kind, setKind] = useState<RuntimeKind>("codex");
  const [kindTouched, setKindTouched] = useState(false);
  const [model, setModel] = useState("");
  const [effort, setEffort] = useState("medium");
  const [workingDir, setWorkingDir] = useState("");
  const [agentName, setAgentName] = useState(t("助手"));
  const [submitting, setSubmitting] = useState(false);
  const [detecting, setDetecting] = useState(false);
  const [savingProxy, setSavingProxy] = useState(false);
  const [proxyValue, setProxyValue] = useState("");
  const [error, setError] = useState<string | null>(null);

  const selected = runtimes.find((runtime) => runtime.kind === kind);
  const defaultRuntime = useMemo(() => pickDefaultRuntime(runtimes), [runtimes]);
  const savedEnv = bootstrap?.settings.runtimeEnv?.[kind] ?? {};
  const savedProxy = useMemo(() => {
    const entry = Object.entries(savedEnv).find(
      ([key, value]) => key.trim().toUpperCase() === "HTTPS_PROXY" && typeof value === "string",
    );
    return typeof entry?.[1] === "string" ? entry[1].trim() : "";
  }, [savedEnv]);

  useEffect(() => {
    if (!kindTouched && defaultRuntime) setKind(defaultRuntime.kind);
  }, [defaultRuntime, kindTouched]);

  useEffect(() => {
    if (runtimes.length === 0) return;
    if (!runtimes.some((runtime) => runtime.kind === kind)) {
      setKind(defaultRuntime?.kind ?? runtimes[0].kind);
    }
  }, [defaultRuntime, kind, runtimes]);

  useEffect(() => {
    if (!selected) {
      setModel("");
      return;
    }
    const preferred = selected.models.find((entry) => entry.isDefault) ?? selected.models[0];
    setModel((previous) =>
      selected.models.some((entry) => entry.id === previous) ? previous : preferred?.id ?? "",
    );
  }, [selected]);

  useEffect(() => {
    setProxyValue(savedProxy);
  }, [kind, savedProxy]);

  const selectedModel = selected?.models.find((entry) => entry.id === model);
  const effortOptions = selectedModel?.efforts.length ? selectedModel.efforts : ["low", "medium", "high"];
  const activeEffort = pickEffortForModel(selectedModel, effort) ?? (effortOptions.includes(effort) ? effort : "medium");
  const selectedReady = Boolean(selected?.available && selected.adapterReady && selected.loggedIn);
  const canSubmit = Boolean(selectedReady && model.trim());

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

  async function enterWithoutRuntime() {
    if (submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      await rpc("app.completeOnboarding", {
        runtime: selected?.kind ?? runtimes[0]?.kind ?? "codex",
        model: model.trim(),
        effort: "medium",
        workingDir: workingDir.trim() || null,
        agentName: agentName.trim() || t("助手"),
      });
      await refresh();
      toast(t("已进入 Agenta，可随时在「设置 → 运行时与账号」完成安装和登录。"), "success");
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

  async function detectRuntimes() {
    if (detecting) return;
    setDetecting(true);
    setError(null);
    try {
      await rpc("app.detectRuntimes", {});
      await refresh();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setDetecting(false);
    }
  }

  async function saveProxy(value: string) {
    if (savingProxy || !selected) return;
    setSavingProxy(true);
    setError(null);
    try {
      const vars: Record<string, string> = {};
      for (const [key, raw] of Object.entries(savedEnv)) {
        if (typeof raw !== "string" || !raw.trim()) continue;
        if (key.trim().toUpperCase() === "HTTPS_PROXY") continue;
        vars[key] = raw;
      }
      const proxy = value.trim();
      if (proxy) vars.HTTPS_PROXY = proxy;
      const params: UpdateSettingsParams = {
        defaultAgentId: null,
        defaultGroupId: null,
        routerAgentId: null,
        defaultWorkspaceId: null,
        clearDefaultWorkspace: null,
        theme: null,
        captureShortcut: null,
        weeklyReview: null,
        chiefReview: null,
        runtimeEnv: { [selected.kind]: vars },
      };
      await rpc("settings.update", params);
      await rpc("app.detectRuntimes", {});
      await refresh();
      setProxyValue(proxy);
      toast(t("代理与环境变量已保存并重新检测"), "success");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setSavingProxy(false);
    }
  }

  function installTip(runtime: RuntimeKind) {
    const tips: Partial<Record<RuntimeKind, { command?: string; message?: string }>> = {
      codex: { command: "npm i -g @openai/codex" },
      antigravity: { message: "未安装 Antigravity CLI。请先安装本机 Antigravity CLI / ACP 入口，或在下方手动指定可执行文件路径。" },
      dsh: { message: "未安装 DSH CLI。请先安装并配置本机 dsh CLI，或在下方手动指定可执行文件路径。" },
    };
    const tip = tips[runtime];
    if (!tip) return null;
    const { command, message } = tip;
    if (command) {
      return (
        <div className="onboarding-install-tip">
          <span>{t("未安装 Codex CLI。可在终端执行：")}</span>
          <div className="onboarding-install-command">
            <code>{command}</code>
            <button
              type="button"
              className="ghost-button"
              onClick={() => void copyTextWithFeedback(command, toast)}
            >
              <CopyIcon size={14} aria-hidden="true" />
              {t("复制")}
            </button>
          </div>
        </div>
      );
    }
    return <div className="onboarding-install-tip">{t(message ?? "")}</div>;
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
            <div className="onboarding-runtime-header">
              <div className="field-label" id="onboarding-runtime-label">{t("运行时（已自动检测本机）")}</div>
              <button
                type="button"
                className="ghost-button"
                disabled={detecting || savingProxy}
                onClick={() => void detectRuntimes()}
              >
                <RefreshCwIcon size={14} aria-hidden="true" />
                {detecting ? t("检测中…") : t("重新检测")}
              </button>
            </div>
            <ChoiceSelect
              aria-labelledby="onboarding-runtime-label"
              value={kind}
              options={runtimes.map((runtime) => ({
                value: runtime.kind,
                label: runtimeLabel[runtime.kind] + " · " + t(runtimeStatusLabel(runtime)),
              }))}
              onChange={(value) => {
                setKindTouched(true);
                setKind(value);
              }}
            />
            {ready.length === 0 ? (
              <p className="onboarding-runtime-empty">
                {t("未检测到可用的本机运行时。请先安装并登录 Codex、Antigravity 或 DSH，然后点击重新检测。")}
              </p>
            ) : null}
            {selected && selectedReady ? (
              <p className="settings-row-meta">
                {selected.kind === "fake"
                  ? t("本地演示，不消耗 token")
                  : selected.accountLabel || t("已登录")}
              </p>
            ) : null}
            {selected && !selectedReady ? (
              <div className="onboarding-setup-card">
                <p className="settings-row-meta">{t(selected.detail)}</p>
                {!selected.available ? installTip(selected.kind) : null}
                <RuntimeAccess
                  key={selected.kind}
                  runtime={selected}
                  config={bootstrap?.settings.runtimeConfig?.[selected.kind]}
                  auth={auth[selected.kind]}
                  disabled={submitting || detecting}
                  detect={detectRuntimes}
                />
                <SettingsDisclosure label={t("代理设置")} summary={savedProxy ? t("已配置") : t("可选")}>
                  <div className="runtime-access-row">
                    <input
                      className="text-input"
                      aria-label="HTTPS_PROXY"
                      placeholder="http://127.0.0.1:17890"
                      value={proxyValue}
                      disabled={submitting || detecting || savingProxy}
                      onChange={(event) => setProxyValue(event.target.value)}
                    />
                    {savedProxy ? (
                      <button
                        type="button"
                        className="ghost-button onboarding-proxy-clear"
                        disabled={submitting || detecting || savingProxy}
                        onClick={() => void saveProxy("")}
                      >
                        {t("清空")}
                      </button>
                    ) : null}
                    <button
                      type="button"
                      className="ghost-button onboarding-proxy-save"
                      disabled={submitting || detecting || savingProxy || proxyValue.trim() === savedProxy}
                      onClick={() => void saveProxy(proxyValue)}
                    >
                      {savingProxy ? t("保存并检测中…") : t("保存并重新检测")}
                    </button>
                  </div>
                  <p className="settings-row-meta">
                    {t("仅对当前运行时生效；保存后会自动重新检测，新会话立即生效。")}
                  </p>
                </SettingsDisclosure>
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
          <div className="onboarding-foot-actions">
            {!canSubmit ? (
              <button
                type="button"
                className="ghost-button"
                disabled={submitting}
                onClick={() => void enterWithoutRuntime()}
              >
                {t("稍后配置，先进入应用")}
              </button>
            ) : null}
            <button
              type="submit"
              className="primary-button"
              disabled={!canSubmit || submitting}
            >
              {submitting ? t("正在创建…") : t("开始使用")}
            </button>
          </div>
        </div>
      </form>
    </div>
  );
}
