import { PlusIcon, XIcon } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { runtimeLabel, runtimeStatusLabel } from "../lib/format";
import { t } from "../lib/i18n";
import type { Bootstrap, RuntimeInfo, RuntimeKind, UpdateSettingsParams } from "../protocol";
import { useApp } from "../state";
import { RuntimeIcon } from "./RuntimeIcon";
import { SettingsEntityPanel, SettingsPage, SettingsStatus } from "./SettingsPage";

const RUNTIME_ORDER: readonly RuntimeKind[] = ["codex", "antigravity", "dsh", "fake"];

const RESERVED_ENV_KEYS = new Set([
  "AGENTA_HOME",
  "AGENTA_SESSION_ID",
  "AGENTA_PORT",
  "AGENTA_AUTH_TOKEN",
  "DSH_HOME",
  "CODEX_HOME",
  "ELECTRON_RUN_AS_NODE",
]);

function runtimeReady(runtime: RuntimeInfo) {
  return runtime.available && runtime.adapterReady && (runtime.loggedIn || runtime.kind === "fake");
}

function runtimeStatusTone(runtime: RuntimeInfo): "ok" | "warn" | "off" {
  if (!runtime.available) return "off";
  return runtimeReady(runtime) ? "ok" : "warn";
}

function formatVersion(version: string | null | undefined): string | undefined {
  const cleaned = version?.replace(/^codex-cli\s+/, "").trim();
  if (!cleaned) return undefined;
  return cleaned.startsWith("v") ? cleaned : `v${cleaned}`;
}

type EnvRow = { id: number; key: string; value: string };

function rowsFromMap(env: Record<string, string | undefined> | undefined, nextId: () => number): EnvRow[] {
  if (!env) return [];
  return Object.entries(env)
    .filter((entry): entry is [string, string] => typeof entry[1] === "string" && entry[1] !== "")
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, value]) => ({ id: nextId(), key, value }));
}

function canonicalEnvMap(env: Record<string, string | undefined> | undefined): Record<string, string> {
  if (!env) return {};
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(env).sort(([a], [b]) => a.localeCompare(b))) {
    if (typeof value === "string" && value !== "") {
      result[key] = value;
    }
  }
  return result;
}

function sameEnvMap(a: Record<string, string>, b: Record<string, string>): boolean {
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  return keysA.every((key, index) => key === keysB[index] && a[key] === b[key]);
}

function validateEnvRows(
  rows: EnvRow[],
): { ok: true; vars: Record<string, string> } | { ok: false; error: string } {
  const vars: Record<string, string> = {};
  for (const row of rows) {
    const key = row.key.trim();
    const value = row.value.trim();
    if (!key && !value) continue;
    if (!key) {
      return { ok: false, error: t("存在未填写变量名的环境变量行。") };
    }
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
      return { ok: false, error: t("环境变量名「{0}」不合法。", key) };
    }
    if (RESERVED_ENV_KEYS.has(key)) {
      return { ok: false, error: t("不允许覆盖内部保留环境变量「{0}」。", key) };
    }
    if (Object.hasOwn(vars, key)) {
      return { ok: false, error: t("存在重复的环境变量「{0}」。", key) };
    }
    if (value) {
      vars[key] = value;
    }
  }
  const sorted: Record<string, string> = {};
  for (const key of Object.keys(vars).sort()) {
    sorted[key] = vars[key];
  }
  return { ok: true, vars: sorted };
}

function RuntimeEnvEditor({
  runtime,
  savedEnv,
  detecting,
  onSave,
}: {
  runtime: Exclude<RuntimeKind, "fake">;
  savedEnv: Record<string, string | undefined> | undefined;
  detecting: boolean;
  onSave: (runtime: RuntimeKind, vars: Record<string, string>) => Promise<void>;
}) {
  const seqRef = useRef(1);
  const nextId = () => seqRef.current++;
  const savedCanonical = useMemo(() => canonicalEnvMap(savedEnv), [savedEnv]);
  const savedSignature = JSON.stringify(savedCanonical);
  const [rows, setRows] = useState<EnvRow[]>(() => rowsFromMap(savedCanonical, nextId));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setRows(rowsFromMap(savedCanonical, nextId));
    setError(null);
  }, [runtime, savedSignature]);

  const busy = saving || detecting;
  const parsedPreview = validateEnvRows(rows);
  const dirty = !parsedPreview.ok
    || rows.some((row) => !row.key.trim() && !row.value.trim())
    || !sameEnvMap(parsedPreview.vars, savedCanonical);
  const hasSaved = Object.keys(savedCanonical).length > 0;
  const hasProxyKey = rows.some((row) => row.key.trim().toUpperCase() === "HTTPS_PROXY");

  function addVariable(key = "", value = "") {
    setError(null);
    setRows((current) => [...current, { id: nextId(), key, value }]);
  }

  function applyProxyTemplate() {
    setError(null);
    setRows((current) => {
      const next = current.filter((row) => row.key.trim() !== "" || row.value.trim() !== "");
      if (!next.some((row) => row.key.trim().toUpperCase() === "HTTPS_PROXY")) {
        next.push({ id: nextId(), key: "HTTPS_PROXY", value: "http://127.0.0.1:17890" });
      }
      if (!next.some((row) => row.key.trim().toUpperCase() === "NO_PROXY")) {
        next.push({ id: nextId(), key: "NO_PROXY", value: "127.0.0.1,localhost,::1" });
      }
      return next;
    });
  }

  async function handleSave() {
    const validated = validateEnvRows(rows);
    if (!validated.ok) {
      setError(validated.error);
      return;
    }
    setError(null);
    setSaving(true);
    try {
      await onSave(runtime, validated.vars);
    } catch {
      // handled by rpc
    } finally {
      setSaving(false);
    }
  }

  async function handleClear() {
    setError(null);
    if (!hasSaved) {
      setRows([]);
      return;
    }
    setSaving(true);
    try {
      await onSave(runtime, {});
      setRows([]);
    } catch {
      // handled by rpc
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="settings-entity-block">
      <div className="runtime-section-head">
        <div>
          <h3>{t("环境变量")}</h3>
          <p className="settings-row-meta">{t("仅对当前运行时生效；保存后会自动重新检测，新会话立即生效。")}</p>
        </div>
        <div className="runtime-section-actions">
          {!hasProxyKey ? (
            <button className="ghost-button" type="button" disabled={busy} onClick={applyProxyTemplate}>
              {t("填入代理模板")}
            </button>
          ) : null}
          <button className="ghost-button" type="button" disabled={busy} onClick={() => addVariable()}>
            <PlusIcon className="size-3.5" aria-hidden="true" />
            <span>{t("添加变量")}</span>
          </button>
        </div>
      </div>

      {rows.length > 0 ? (
        <div className="runtime-kv-list">
          {rows.map((row) => (
            <div className="runtime-kv-row" key={row.id}>
              <input
                className="text-input runtime-env-input"
                type="text"
                aria-label={t("环境变量名")}
                placeholder="HTTPS_PROXY"
                value={row.key}
                disabled={busy}
                spellCheck={false}
                autoCapitalize="off"
                onChange={(event) => {
                  const key = event.target.value;
                  setError(null);
                  setRows((current) => current.map((item) => item.id === row.id ? { ...item, key } : item));
                }}
              />
              <input
                className="text-input runtime-env-input"
                type="text"
                aria-label={t("环境变量值")}
                placeholder="http://127.0.0.1:17890"
                value={row.value}
                disabled={busy}
                spellCheck={false}
                autoCapitalize="off"
                onChange={(event) => {
                  const value = event.target.value;
                  setError(null);
                  setRows((current) => current.map((item) => item.id === row.id ? { ...item, value } : item));
                }}
              />
              <button
                className="ghost-button runtime-kv-remove"
                type="button"
                aria-label={t("移除变量")}
                disabled={busy}
                onClick={() => {
                  setError(null);
                  setRows((current) => current.filter((item) => item.id !== row.id));
                }}
              >
                <XIcon className="size-3.5" aria-hidden="true" />
              </button>
            </div>
          ))}
        </div>
      ) : (
        <p className="settings-row-meta runtime-kv-empty">{t("尚未配置自定义环境变量。")}</p>
      )}

      {error ? <p className="runtime-env-error">{error}</p> : null}

      <div className="settings-actions runtime-env-actions">
        <button
          className="ghost-button"
          type="button"
          disabled={busy || (!hasSaved && rows.length === 0)}
          onClick={() => void handleClear()}
        >
          {t("清空")}
        </button>
        <button
          className="primary-button"
          type="button"
          disabled={busy || !dirty}
          onClick={() => void handleSave()}
        >
          {saving ? t("保存并检测中…") : t("保存并重新检测")}
        </button>
      </div>
    </div>
  );
}

export function RuntimesView() {
  const { bootstrap, rpc, refresh, toast } = useApp();
  const runtimes = useMemo(
    () =>
      [...(bootstrap?.runtimes ?? [])].sort(
        (a, b) => RUNTIME_ORDER.indexOf(a.kind) - RUNTIME_ORDER.indexOf(b.kind),
      ),
    [bootstrap?.runtimes],
  );
  const [selectedKind, setSelectedKind] = useState<RuntimeKind>("codex");
  const [detecting, setDetecting] = useState(false);

  const selected = runtimes.find((entry) => entry.kind === selectedKind) ?? runtimes[0];

  async function detectRuntimes() {
    setDetecting(true);
    try {
      const detected = await rpc<Bootstrap["runtimes"]>("app.detectRuntimes", {});
      toast(t("检测完成：{0} 个可用", detected.filter(runtimeReady).length), "success");
      await refresh();
    } catch {
      // handled by rpc
    } finally {
      setDetecting(false);
    }
  }

  async function saveRuntimeEnv(runtime: RuntimeKind, vars: Record<string, string>) {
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
      runtimeEnv: { [runtime]: vars },
    };
    await rpc("settings.update", params);
    await rpc("app.detectRuntimes", {});
    await refresh();
    toast(t("代理与环境变量已保存并重新检测"), "success");
  }

  const selectedVersion = formatVersion(selected?.version);
  const selectedSubtitle = selected
    ? [selectedVersion, selected.authStatus === "authentication_required"
      ? null : t("{0} 个模型", selected.models.length)].filter(Boolean).join(" · ")
    : undefined;

  return (
    <SettingsPage
      wide
      title={t("运行时")}
      subtitle={t("查看本地运行时状态，并为每个运行时单独配置代理与环境变量。")}
      action={
        <button className="ghost-button" type="button" disabled={detecting} onClick={() => void detectRuntimes()}>
          {detecting ? t("检测中…") : t("重新检测运行时")}
        </button>
      }
    >
      {selected ? (
        <SettingsEntityPanel
          listLabel={t("运行时列表")}
          items={runtimes.map((runtime) => {
            const version = formatVersion(runtime.version);
            return {
              id: runtime.kind,
              name: runtimeLabel[runtime.kind],
              subtitle: version ?? (runtime.authStatus === "authentication_required"
                ? "" : t("{0} 个模型", runtime.models.length)),
              icon: <RuntimeIcon runtime={runtime.kind} size={20} />,
              badge: (
                <SettingsStatus tone={runtimeStatusTone(runtime)}>
                  {t(runtimeStatusLabel(runtime))}
                </SettingsStatus>
              ),
            };
          })}
          selectedId={selected.kind}
          onSelect={(id) => setSelectedKind(id as RuntimeKind)}
          title={runtimeLabel[selected.kind]}
          subtitle={selectedSubtitle}
          action={
            <SettingsStatus tone={runtimeStatusTone(selected)}>
              {t(runtimeStatusLabel(selected))}
            </SettingsStatus>
          }
        >
          <div className="settings-entity-block">
            <h3>{t("连接状态")}</h3>
            <div className="settings-detail-text">{t(selected.detail)}</div>
            {selected.path ? (
              <dl className="settings-data" style={{ marginTop: 10 }}>
                <dt>{t("路径")}</dt>
                <dd><code>{selected.path}</code></dd>
              </dl>
            ) : null}
          </div>

          {selected.kind !== "fake" ? (
            <RuntimeEnvEditor
              runtime={selected.kind}
              savedEnv={bootstrap?.settings.runtimeEnv?.[selected.kind]}
              detecting={detecting}
              onSave={saveRuntimeEnv}
            />
          ) : null}

          <div className="settings-entity-block">
            <h3>{t("可用模型")}</h3>
            {selected.authStatus === "authentication_required" ? (
              <p className="settings-row-meta">{t("登录后可检测可用模型。")}</p>
            ) : selected.models.length > 0 ? (
              <ul className="runtime-model-list">
                {selected.models.map((model) => (
                  <li className="runtime-model-row" key={model.id}>
                    <div className="runtime-model-title">
                      <strong>{model.name}</strong>
                      {model.isDefault ? <span className="runtime-model-default">{t("默认")}</span> : null}
                    </div>
                    <div className="runtime-model-meta">
                      <code>{model.id}</code>
                      {model.efforts.length > 0 ? <span> · {model.efforts.join(" / ")}</span> : null}
                    </div>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="settings-row-meta">{t("暂无可用模型。")}</p>
            )}
          </div>
        </SettingsEntityPanel>
      ) : (
        <div className="settings-panel">
          <p className="settings-empty">{t("暂无运行时信息")}</p>
        </div>
      )}
    </SettingsPage>
  );
}
