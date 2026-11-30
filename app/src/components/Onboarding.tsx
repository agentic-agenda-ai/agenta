import { useEffect, useMemo, useState } from "react";
import type { Effort, RuntimeInfo, RuntimeKind } from "../protocol";
import { effortLabel, runtimeLabel } from "../lib/format";
import { useApp } from "../state";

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
  const [agentName, setAgentName] = useState("助手");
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
        agentName: agentName.trim() || "助手",
      });
      await refresh();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setSubmitting(false);
    }
  }

  async function pickDirectory() {
    const directory = await window.agenta?.pickDirectory();
    if (directory) setWorkingDir(directory);
  }

  function status(runtime: RuntimeInfo) {
    if (!runtime.available) {
      return <span className="status-off">● 未安装</span>;
    }
    if (!runtime.adapterReady) {
      return <span className="status-warn">● 待接入</span>;
    }
    if (runtime.kind === "fake") {
      return <span className="status-ok">● 可用</span>;
    }
    return runtime.loggedIn ? (
      <span className="status-ok">● 已登录</span>
    ) : (
      <span className="status-warn">● 未登录</span>
    );
  }

  return (
    <div className="overlay">
      <div className="onboarding-sheet">
        <div className="steps">
          <i className="on" />
          <i />
        </div>
        <div className="onboarding-head">
          <h1>欢迎使用 Agenta</h1>
          <p>先配一个默认 Agent，它会帮你对话、分拣 Todo、干活。其他的以后再配。</p>
        </div>
        <div className="onboarding-body">
          <div>
            <div className="field-label">运行时（已自动检测本机）</div>
            <div className="runtime-grid">
              {runtimes.map((runtime) => {
                const disabled = !runtime.available || !runtime.adapterReady;
                return (
                  <button
                    key={runtime.kind}
                    className={`runtime-option${runtime.kind === kind ? " active" : ""}`}
                    disabled={disabled}
                    onClick={() => setKind(runtime.kind)}
                    title={runtime.detail}
                  >
                    <div className="name">
                      <span>{runtimeLabel[runtime.kind]}</span>
                      {status(runtime)}
                    </div>
                    <div className="desc">
                      {runtime.kind === "fake"
                        ? "本地演示，不消耗 token"
                        : runtime.path || runtime.detail}
                    </div>
                  </button>
                );
              })}
            </div>
            {ready.length === 0 ? (
              <div className="what-box" style={{ marginTop: 8, color: "#ffb340" }}>
                没有可用的运行时。请安装并登录 Codex，或先使用 Fake 运行时体验。
              </div>
            ) : null}
          </div>

          <div className="row-2">
            <div>
              <div className="field-label">模型</div>
              {selected && selected.models.length > 0 ? (
                <select
                  className="select"
                  value={model}
                  onChange={(event) => setModel(event.target.value)}
                >
                  {selected.models.map((entry) => (
                    <option key={entry.id} value={entry.id}>
                      {entry.name}
                    </option>
                  ))}
                </select>
              ) : (
                <input
                  className="text-input"
                  value={model}
                  onChange={(event) => setModel(event.target.value)}
                  placeholder="模型 ID"
                />
              )}
            </div>
            <div>
              <div className="field-label">思考强度</div>
              <div className="effort">
                {effortOptions.map((option) => (
                  <button
                    key={option}
                    className={effort === option ? "active" : ""}
                    onClick={() => setEffort(option)}
                  >
                    {effortLabel[option]}
                  </button>
                ))}
              </div>
            </div>
          </div>

          <div>
            <div className="field-label">默认工作目录（可选）</div>
            <div style={{ display: "flex", gap: 8 }}>
              <input
                className="text-input"
                value={workingDir}
                onChange={(event) => setWorkingDir(event.target.value)}
                placeholder="~/Documents/projects/..."
              />
              <button className="ghost-button" onClick={pickDirectory} type="button">
                选择…
              </button>
            </div>
          </div>

          <div>
            <div className="field-label">Agent 名称</div>
            <input
              className="text-input"
              value={agentName}
              onChange={(event) => setAgentName(event.target.value)}
              placeholder="助手"
            />
          </div>

          <div className="what-box">
            完成后会自动创建：
            <br />· <b>Agent「{agentName || "助手"}」</b>：使用 {runtimeLabel[kind]} · {model || "模型"}
            <br />· <b>小组「默认组」</b>：{agentName || "助手"} 当组长
            <br />· <b>路由</b>：由 {agentName || "助手"} 负责分拣
            <br />
            <span style={{ color: "#8a8a90" }}>
              之后可以在 设置 › Agent / 小组 / 路由 里分别改
            </span>
          </div>

          {error ? (
            <div className="what-box" style={{ color: "#ff8a84" }}>
              {error}
            </div>
          ) : null}
        </div>
        <div className="onboarding-foot">
          <span className="hint">也可以从模板开始 ›</span>
          <button
            className="primary-button"
            disabled={!canSubmit || submitting}
            onClick={submit}
          >
            {submitting ? "正在创建…" : "开始使用"}
          </button>
        </div>
      </div>
    </div>
  );
}
