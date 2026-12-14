import { PlusIcon, RefreshCwIcon, SearchIcon, Trash2Icon, XIcon, ZapIcon } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { formatEffortLabel, runtimeLabel, runtimeStatusLabel } from "../lib/format";
import { t } from "../lib/i18n";
import type { Bootstrap, RuntimeInfo, RuntimeKind, UpdateSettingsParams } from "../protocol";
import { useApp } from "../state";
import { RuntimeIcon } from "./RuntimeIcon";
import { matchesModel } from "../lib/model-favorites";
import { CodexAccountSelect } from "./CodexAccounts";
import { RefreshCodexButton } from "./ModelControls";
import { SearchField } from "./SearchField";
import { SettingsDisclosure, SettingsEntityPanel, SettingsPage, SettingsStatus } from "./SettingsPage";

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
  const { bootstrap, rpc, refresh, toast, connection } = useApp();
  const runtimes = useMemo(
    () =>
      [...(bootstrap?.runtimes ?? [])].sort(
        (a, b) => RUNTIME_ORDER.indexOf(a.kind) - RUNTIME_ORDER.indexOf(b.kind),
      ),
    [bootstrap?.runtimes],
  );
  const [selectedKind, setSelectedKind] = useState<RuntimeKind>("codex");
  const [detecting, setDetecting] = useState(false);

  const [accountId, setAccountId] = useState("");
  const [removing, setRemoving] = useState(false);
  const [search, setSearch] = useState("");
  const base = runtimes.find((entry) => entry.kind === selectedKind) ?? runtimes[0];
  const accounts = bootstrap?.codexAccounts ?? [];
  const account = base?.kind === "codex" ? accounts.find((entry) => entry.id === accountId) : undefined;
  const selected = account?.runtime ?? base;
  const agents = bootstrap?.agents.filter((agent) =>
    agent.runtime === selected?.kind && (agent.codexAccountId || "") === (account?.id ?? "")) ?? [];
  const linked = agents.length > 0 || (account && bootstrap?.sessions.some((s) => s.codexAccountId === account.id));
  const models = selected?.models.filter((model) => matchesModel(search, model.name, model.id, selected.name)) ?? [];
  const offline = connection !== "online";

  const [signingIn, setSigningIn] = useState(false);

  async function signInAntigravity() {
    setSigningIn(true);
    try {
      const detected = await rpc<Bootstrap["runtimes"]>("runtime.loginAntigravity", {});
      const verified = detected.some((entry) => entry.kind === "antigravity" && runtimeReady(entry));
      await refresh();
      if (verified) {
        setSearch("");
        toast(t("Antigravity 已登录，模型目录已刷新"), "success");
      } else {
        toast(t("未能确认登录状态，请重新检测运行时"), "warning");
      }
    } catch {
      // RPC errors are displayed by the app.
    } finally {
      setSigningIn(false);
    }
  }

  async function removeAccount() {
    if (!account || linked || removing || !window.confirm(t("移除「{0}」？原目录和登录状态会保留。", account.name))) return;
    setRemoving(true);
    try {
      await rpc("codexAccount.remove", { accountId: account.id });
      setAccountId("");
      setSearch("");
      toast(t("已移除账号"), "success");
    } catch {
      // The RPC client displays any conflicting Agent or session.
    } finally {
      setRemoving(false);
    }
  }

  async function detectRuntimes() {
    setDetecting(true);
    try {
      const [detected] = await Promise.all([
        rpc<Bootstrap["runtimes"]>("app.detectRuntimes", {}),
        ...accounts.map(({ id }) => rpc("runtime.refreshCodex", { accountId: id })),
      ]);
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
    await Promise.all([
      rpc("app.detectRuntimes", {}),
      ...(runtime === "codex" ? accounts.map(({ id }) => rpc("runtime.refreshCodex", { accountId: id })) : []),
    ]);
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
      title={t("运行时与账号")}
      subtitle={t("检查模型和登录状态。在 Agent 库为不同 Agent 指定账号。")}
      action={
        <button className="ghost-button" type="button" disabled={detecting || signingIn || offline} onClick={() => void detectRuntimes()}>
          <RefreshCwIcon size={14} aria-hidden="true" />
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
          onSelect={(id) => { setSelectedKind(id as RuntimeKind); setSearch(""); }}
          title={runtimeLabel[selected.kind]}
          subtitle={selectedSubtitle}
          action={
            <SettingsStatus tone={runtimeStatusTone(selected)}>
              {t(runtimeStatusLabel(selected))}
            </SettingsStatus>
          }
        >
          {selected.kind === "codex" ? (
            <div className="settings-entity-block codex-account-block">
              <div className="account-identity">
                <h3>{t("Codex 账号")}</h3>
                <CodexAccountSelect value={account?.id ?? ""} showAdd disabled={removing}
                  onChange={(id) => { setAccountId(id); setSearch(""); }} />
                {account ? (
                  <button type="button" className="catalog-refresh" disabled={removing || offline || linked}
                    title={linked ? t("仍有关联的 Agent 或会话") : t("移除账号")}
                    aria-label={t("移除账号")} data-tooltip={t("移除账号")} onClick={() => void removeAccount()}>
                    <Trash2Icon size={14} aria-hidden="true" />
                  </button>
                ) : null}
              </div>
              <div className="settings-row-meta">
                {agents.length ? t("关联 Agent · {0}", agents.map((agent) => agent.name).join("、")) : t("尚未关联 Agent")}
                {account ? <span> · {t("上次检测 {0}", new Date(account.checkedAt).toLocaleString())}</span> : null}
              </div>
              {account ? <code className="settings-row-meta">{account.home}</code> : null}
            </div>
          ) : null}
          {selected.kind === "antigravity" && !selected.loggedIn && selected.available ? (
            <div className="settings-entity-block">
              <div className="account-identity">
                <h3>{t("Google 个人账号")}</h3>
                {!window.agenta?.remoteId ? (
                  <button type="button" className="primary-button" disabled={offline || detecting || signingIn}
                    onClick={() => void signInAntigravity()}>
                    {signingIn ? t("等待浏览器授权…") : t("登录 Antigravity")}
                  </button>
                ) : null}
              </div>
              <p className="settings-row-meta" role="status">
                {window.agenta?.remoteId ? t("请在远程主机登录 Antigravity 后重新检测。")
                  : t("在浏览器中完成 Google 授权后，自动刷新模型目录。")}
              </p>
            </div>
          ) : null}
          {selected.kind !== "fake" ? (
            <SettingsDisclosure label={t("环境变量与代理")}
              summary={t("已设置 {0} 项", Object.keys(bootstrap?.settings.runtimeEnv?.[selected.kind] ?? {}).length)}>
              <RuntimeEnvEditor runtime={selected.kind} savedEnv={bootstrap?.settings.runtimeEnv?.[selected.kind]}
                detecting={detecting || signingIn || offline} onSave={saveRuntimeEnv} />
            </SettingsDisclosure>
          ) : null}
          <SettingsDisclosure label={t("连接诊断")} summary={selectedVersion}>
            <div className="settings-detail-text">{t(selected.detail)}</div>
            {selected.path ? <code className="runtime-binary-path">{selected.path}</code> : null}
          </SettingsDisclosure>
          <div className="settings-entity-block runtime-catalog">
            <div className="runtime-catalog-heading">
              <h3>{t("模型目录")}</h3>
              <span className="settings-row-meta" aria-live="polite">{selected.authStatus === "authentication_required" ? null : search ? `${models.length} / ${selected.models.length}` : selected.models.length}</span>
              {selected.kind === "codex" ? <>
                {selected.modelSource === "live" ? <span className="runtime-source">{t("实时查询")}</span> : null}
                {selected.modelSource === "cache" ? <span className="catalog-warning">{t("本地缓存")}</span> : null}
                <RefreshCodexButton accountId={account?.id} disabled={detecting || removing} withLabel />
              </> : null}
            </div>
            {!runtimeReady(selected) || (selected.modelSource && selected.modelSource !== "live")
              ? <p className="catalog-warning">{t(selected.detail)}</p> : null}
            <SearchField className="runtime-search" inputClassName="text-input"
              label={t("按名称或模型 ID 搜索")} value={search} onChange={setSearch} clearOnEscape>
              <SearchIcon size={14} aria-hidden="true" />
            </SearchField>
            {selected.authStatus === "authentication_required" ? (
              <p className="settings-row-meta">{t("登录后可检测可用模型。")}</p>
            ) : models.length ? (
              <ul className="runtime-model-list">
                {models.map((model) => (
                  <li className="runtime-model-row" key={model.id}>
                    <div className="runtime-model-title">
                      <strong>{model.name}</strong>
                      {model.isDefault ? <span className="runtime-model-default">{t("默认")}</span> : null}
                      {model.codexFast ? <ZapIcon size={13} aria-label={t("支持快速模式")} /> : null}
                    </div>
                    {model.efforts.length > 0 ? (
                      <span className="runtime-model-meta" title={model.efforts.map(formatEffortLabel).join(" / ")}>
                        {model.efforts.map(formatEffortLabel).join(" · ")}
                      </span>
                    ) : null}
                    {model.id.toLowerCase() !== model.name.toLowerCase() ? <code>{model.id}</code> : null}
                  </li>
                ))}
              </ul>
            ) : (
              <p className="settings-row-meta">{t(search ? "没有匹配的模型" : "暂无可用模型。")}</p>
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
