import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { FolderOpenIcon, RefreshCwIcon, Trash2Icon } from "lucide-react";
import { runtimeLabel } from "../lib/format";
import { t } from "../lib/i18n";
import type {
  CustomModelConfig,
  RuntimeInfo,
  RuntimeKind,
  RuntimeUpdateCheck,
  RuntimeUpdateState,
} from "../protocol";
import { runtimeCapabilities, supportsAccountIsolation } from "../lib/runtimeCapabilities";
import { RUNTIME_ORDER, runtimeRegistration } from "../lib/runtimeRegistry";
import { useApp } from "../state";
import { RuntimeIcon } from "./RuntimeIcon";
import { CodexAccountSelect } from "./CodexAccounts";
import { RuntimeAccess, useRuntimeAuth, authBusy } from "./RuntimeAccess";
import { RuntimeUpdateCard } from "./RuntimeUpdateCard";
import { RuntimeDiagnostics } from "./RuntimeDiagnostics";
import { RuntimeModelsSection } from "./RuntimeModelsSection";
import { RuntimeAdvancedSection } from "./RuntimeAdvancedSection";
import {
  mergeRuntimeUpdateChecks,
  runtimeUpdateCheckStale,
  runtimeUpdateNeedsSessionConfirm,
  runtimeUpdateView,
} from "./runtimeUpdateModel";
import { SettingsEntityPanel, SettingsPage, SettingsStatus } from "./SettingsPage";
import { ToggleSwitch } from "./ChoiceControls";
import { copyTextWithFeedback } from "../lib/clipboard";
import {
  dshConfigDir,
  formatVersion,
  mergeCustomModels,
  redactSensitiveText,
  runtimeDisplayStatus,
  runtimeEnabled,
  runtimeReady,
  settingsParams,
} from "./runtimeViewUtils";
import "./model-controls.css";
import "./RuntimesView.css";

export function RuntimesView() {
  const { bootstrap, rpc, toast, connection, runtimeUpdates } = useApp();
  const runtimes = useMemo(() => {
    const effectiveEnabled = (runtime: RuntimeInfo) => {
      const configEnabled = bootstrap?.settings.runtimeConfig?.[runtime.kind]?.enabled;
      return configEnabled != null ? configEnabled !== false : runtimeEnabled(runtime);
    };
    return [...(bootstrap?.runtimes ?? [])].sort((a, b) => {
      const enabledA = effectiveEnabled(a);
      const enabledB = effectiveEnabled(b);
      if (enabledA !== enabledB) return enabledA ? -1 : 1;
      return RUNTIME_ORDER.indexOf(a.kind) - RUNTIME_ORDER.indexOf(b.kind);
    });
  }, [bootstrap?.runtimes, bootstrap?.settings.runtimeConfig]);
  const [selectedKind, setSelectedKind] = useState<RuntimeKind>("codex");
  const [accountId, setAccountId] = useState("");
  const [removing, setRemoving] = useState(false);
  const [detectingKind, setDetectingKind] = useState<RuntimeKind | null>(null);
  const [checks, setChecks] = useState<Partial<Record<RuntimeKind, RuntimeUpdateCheck>>>({});
  const [checkingKind, setCheckingKind] = useState<RuntimeKind | null>(null);
  const [startingUpdate, setStartingUpdate] = useState<RuntimeKind | null>(null);
  const [cancellingUpdate, setCancellingUpdate] = useState<RuntimeKind | null>(null);
  const [togglingEnabled, setTogglingEnabled] = useState(false);
  const [dirtySections, setDirtySections] = useState<Record<string, boolean>>({});
  const pathInputRef = useRef<HTMLInputElement>(null);
  const handledUpdatesRef = useRef<Set<string>>(new Set());
  const activeUpdateKindsRef = useRef<Set<RuntimeKind>>(new Set());
  const requestedUpdateKindsRef = useRef<Set<RuntimeKind>>(new Set());

  const base = runtimes.find((entry) => entry.kind === selectedKind) ?? runtimes[0];
  const accounts = bootstrap?.codexAccounts ?? [];
  const account = base && supportsAccountIsolation(runtimeCapabilities(base.kind, runtimes, accounts))
    ? accounts.find((entry) => entry.id === accountId) : undefined;
  const selected = account?.runtime ?? base;
  const selectedConfig = selected ? bootstrap?.settings.runtimeConfig?.[selected.kind] : undefined;
  const selectedEnv = selected ? bootstrap?.settings.runtimeEnv?.[selected.kind] : undefined;
  const selectedSensitiveKeys = selectedConfig?.sensitiveEnvKeys ?? [];
  const selectedConfigEnabled = selectedConfig?.enabled;
  const selectedEnabled = selectedConfigEnabled != null
    ? selectedConfigEnabled !== false
    : base ? runtimeEnabled(base) : selected ? runtimeEnabled(selected) : true;
  const selectedStatus = selected ? runtimeDisplayStatus(selected, selectedEnabled) : null;
  const selectedModels = useMemo(
    () => (selected ? mergeCustomModels(selected.models, selectedConfig?.customModels) : []),
    [selected, selectedConfig?.customModels],
  );
  const agents = bootstrap?.agents.filter((agent) =>
    agent.runtime === selected?.kind && (agent.codexAccountId || "") === (account?.id ?? "")) ?? [];
  const linked = agents.length > 0 || Boolean(account && bootstrap?.sessions.some((session) => session.codexAccountId === account.id));
  const offline = connection !== "online";
  const remote = Boolean(window.agenta?.remoteId);
  const dshDir = dshConfigDir(bootstrap?.home);
  const updateState = selected ? runtimeUpdates?.[selected.kind] : undefined;
  const check = selected ? checks[selected.kind] : undefined;
  const activeSessions = useMemo(
    () => (bootstrap?.sessions ?? []).filter((session) =>
      session.runtime === selected?.kind && (session.status === "starting" || session.status === "running")).length,
    [bootstrap?.sessions, selected?.kind],
  );

  const auth = useRuntimeAuth();
  const signingIn = Object.values(auth).some(authBusy);

  const markDirty = useCallback((section: string, dirty: boolean) => {
    setDirtySections((current) => current[section] === dirty ? current : { ...current, [section]: dirty });
  }, []);
  const markAuthDirty = useCallback((dirty: boolean) => markDirty("auth", dirty), [markDirty]);
  const markModelsDirty = useCallback((dirty: boolean) => markDirty("models", dirty), [markDirty]);
  const markAdvancedDirty = useCallback((dirty: boolean) => markDirty("advanced", dirty), [markDirty]);
  const anyDirty = Object.values(dirtySections).some(Boolean);

  const copy = useCallback((text: string, confirmation: string) => {
    void copyTextWithFeedback(text, toast, confirmation);
  }, [toast]);

  async function openLocalPath(target: string, reveal = false) {
    try {
      await window.agenta?.openPath?.(target, reveal);
    } catch {
      toast(t("无法打开路径"), "error");
    }
  }

  function selectRuntime(nextId: string) {
    const next = nextId as RuntimeKind;
    if (next === selectedKind) return;
    if (anyDirty && !window.confirm(t("当前运行时存在未保存的修改，切换后将丢失。确定切换吗？"))) return;
    setDirtySections({});
    setSelectedKind(next);
    setAccountId("");
  }

  async function detectOne(
    kind: RuntimeKind,
    targetAccountId: string | null,
    options?: { quiet?: boolean },
  ): Promise<RuntimeInfo | null> {
    if (connection !== "online") return null;
    setDetectingKind(kind);
    let info: RuntimeInfo | null = null;
    try {
      const result = await rpc<RuntimeInfo>(
        "runtime.detectOne",
        { runtime: kind, ...(targetAccountId ? { accountId: targetAccountId } : {}) },
        options?.quiet ? { quiet: true } : undefined,
      );
      if (result && typeof result === "object" && "kind" in result) info = result;
    } catch {
      // The RPC client displays failures unless the probe was quiet.
    }
    if (targetAccountId) {
      // The install/update card follows the global runtime, not an account's
      // cached probe. Refresh it after every account detection, sequentially so
      // the account bootstrap reply cannot overwrite a newer global snapshot.
      try {
        await rpc<RuntimeInfo>("runtime.detectOne", { runtime: kind }, { quiet: true });
      } catch {
        // Keep the account detection result when only the global probe fails.
      }
    }
    if (!options?.quiet && info) {
      toast(t("检测完成：{0} 个可用", runtimeReady(info) ? 1 : 0), "success");
    }
    setDetectingKind((current) => current === kind ? null : current);
    return info;
  }

  async function checkUpdate(kind: RuntimeKind, options?: { force?: boolean; announce?: boolean }) {
    if (connection !== "online") return undefined;
    setCheckingKind(kind);
    let found: RuntimeUpdateCheck | undefined;
    try {
      const results = await rpc<RuntimeUpdateCheck[]>(
        "runtime.checkUpdate",
        options?.force ? { runtime: kind, force: true } : { runtime: kind },
        options?.announce ? undefined : { quiet: true },
      );
      if (Array.isArray(results)) {
        found = results.find((item) => item && item.runtime === kind);
        setChecks((current) => mergeRuntimeUpdateChecks(current, results));
      }
      if (options?.announce) {
        const updatable = found?.updateCapability === "auto_managed"
          || found?.updateCapability === "package_manager";
        if (found?.error) {
          toast(redactSensitiveText(found.error), "warning");
        } else if (found?.updateAvailable && found.latestVersion) {
          toast(t("发现新版本 {0}", formatVersion(found.latestVersion) ?? found.latestVersion), "info");
        } else if (found && updatable && found.latestVersion &&
            formatVersion(found.currentVersion) === formatVersion(found.latestVersion)) {
          toast(t("已是最新版本"), "success");
        } else if (found?.updateCapability === "manual" && found.hint) {
          toast(t(redactSensitiveText(found.hint)), "info");
        }
      }
    } catch {
      // The RPC client displays failures unless quiet.
    } finally {
      setCheckingKind((current) => current === kind ? null : current);
    }
    return found;
  }

  useEffect(() => {
    if (connection !== "online") return;
    let cancelled = false;
    void rpc<RuntimeUpdateCheck[]>("runtime.checkUpdate", {}, { quiet: true }).then((items) => {
      if (cancelled || !Array.isArray(items)) return;
      setChecks((current) => mergeRuntimeUpdateChecks(current, items));
    }).catch(() => {});
    return () => { cancelled = true; };
  }, [connection, rpc]);

  // Source/capability changes (detection, a managed switch or daemon upgrade)
  // invalidate cached checks; drop them and refresh quietly in the background.
  useEffect(() => {
    if (connection !== "online") return;
    const stale = runtimes
      .filter((runtime) => runtimeUpdateCheckStale(runtime, checks[runtime.kind]))
      .map((runtime) => runtime.kind);
    if (stale.length === 0) return;
    setChecks((current) => {
      const next = { ...current };
      for (const kind of stale) delete next[kind];
      return next;
    });
    for (const kind of stale) {
      void rpc<RuntimeUpdateCheck[]>("runtime.checkUpdate", { runtime: kind }, { quiet: true })
        .then((items) => {
          if (!Array.isArray(items)) return;
          // A daemon returning the same obsolete snapshot must not cause a request loop.
          const entry = runtimes.find((runtime) => runtime.kind === kind);
          const fresh = items.filter((item) => entry && item?.runtime === kind && !runtimeUpdateCheckStale(entry, item));
          setChecks((current) => mergeRuntimeUpdateChecks(current, fresh));
        })
        .catch(() => {});
    }
  }, [checks, connection, rpc, runtimes]);

  useEffect(() => {
    const updates = (runtimeUpdates ?? {}) as Partial<Record<RuntimeKind, RuntimeUpdateState>>;
    for (const [kind, state] of Object.entries(updates) as Array<[RuntimeKind, RuntimeUpdateState]>) {
      if (!state) continue;
      if (state.phase === "updating" || state.phase === "verifying" || state.phase === "checking") {
        activeUpdateKindsRef.current.add(kind);
        continue;
      }
      if (state.phase !== "succeeded" && state.phase !== "failed" && state.phase !== "cancelled") continue;
      const token = `${kind}:${state.updatedAt}:${state.phase}`;
      if (handledUpdatesRef.current.has(token)) continue;
      const observed = activeUpdateKindsRef.current.has(kind) || requestedUpdateKindsRef.current.has(kind);
      if (!observed) continue;
      handledUpdatesRef.current.add(token);
      activeUpdateKindsRef.current.delete(kind);
      requestedUpdateKindsRef.current.delete(kind);
      if (state.phase === "succeeded") {
        const action = state.action;
        toast(t(action === "manage" ? "「{0}」已切换到 Agenta 托管" : "「{0}」更新完成", runtimeLabel[kind]), "success");
        if (action === "manage") {
          setChecks((current) => {
            if (!(kind in current)) return current;
            const next = { ...current };
            delete next[kind];
            return next;
          });
        } else {
          setChecks((current) => {
            const existing = current[kind];
            if (!existing) return current;
            return {
              ...current,
              [kind]: {
                ...existing,
                currentVersion: state.targetVersion ?? existing.latestVersion ?? existing.currentVersion ?? null,
                updateAvailable: false,
                checkedAt: new Date().toISOString(),
                error: null,
              },
            };
          });
        }
        const extraAccountId = kind === selected?.kind ? account?.id ?? null : null;
        if (extraAccountId) void detectOne(kind, extraAccountId, { quiet: true });
        void checkUpdate(kind, { force: true, announce: false });
      } else if (state.phase === "failed") {
        toast(redactSensitiveText(state.error || t("更新失败")), "error");
      } else {
        toast(t("已取消更新"), "info");
      }
    }
  }, [runtimeUpdates]);

  async function toggleEnabled(kind: RuntimeKind, next: boolean) {
    if (togglingEnabled || offline) return;
    setTogglingEnabled(true);
    try {
      await rpc("settings.update", settingsParams({ runtimeConfig: { [kind]: { enabled: next } } }));
      toast(t(next ? "已启用 {0}" : "已停用 {0}", runtimeLabel[kind]), "success");
      void detectOne(kind, null, { quiet: true });
    } catch {
      // The RPC client displays the error.
    } finally {
      setTogglingEnabled(false);
    }
  }

  async function removeAccount() {
    if (!account || linked || removing || !window.confirm(t("移除「{0}」？原目录和登录状态会保留。", account.name))) return;
    setRemoving(true);
    try {
      await rpc("codexAccount.remove", { accountId: account.id });
      setAccountId("");
      toast(t("已移除账号"), "success");
    } catch {
      // The RPC client displays any conflicting Agent or session.
    } finally {
      setRemoving(false);
    }
  }

  async function saveRuntimeEnv(kind: RuntimeKind, vars: Record<string, string>, sensitiveKeys: string[]) {
    await rpc("settings.update", settingsParams({
      runtimeEnv: { [kind]: vars },
      runtimeConfig: { [kind]: { sensitiveEnvKeys: sensitiveKeys } },
    }));
    await detectOne(kind, kind === selected?.kind ? account?.id ?? null : null, { quiet: true });
    toast(t("代理与环境变量已保存并重新检测"), "success");
  }

  async function saveBinaryPath(kind: RuntimeKind, value: string) {
    await rpc("settings.update", settingsParams({ runtimeConfig: { [kind]: { binaryPath: value.trim() || null } } }));
    await detectOne(kind, kind === selected?.kind ? account?.id ?? null : null, { quiet: true });
    toast(t("可执行文件路径已保存并重新检测"), "success");
  }

  async function saveCustomModels(kind: RuntimeKind, models: CustomModelConfig[]) {
    await rpc("settings.update", settingsParams({ runtimeConfig: { [kind]: { customModels: models } } }));
    toast(t("自定义模型已保存"), "success");
    const info = runtimes.find((entry) => entry.kind === kind);
    if (info && runtimeEnabled(info)) void detectOne(kind, null, { quiet: true });
  }

  async function runUpdate(kind: RuntimeKind) {
    if (offline) return;
    const info = runtimes.find((entry) => entry.kind === kind);
    if (!info) return;
    const check = checks[kind];
    const view = runtimeUpdateView(info, check);
    const action = view.requestAction;
    if (!action || view.manualProtected) return;
    if (view.canManage) {
      if (activeSessions > 0) {
        const message = t("当前有 {0} 个会话正在运行，切换到 Agenta 托管不会中断当前会话，仅对新会话生效", activeSessions);
        if (!window.confirm(message)) return;
      }
    } else if (runtimeUpdateNeedsSessionConfirm(info) && activeSessions > 0) {
      const message = t("当前有 {0} 个会话正在运行，更新不会中断当前会话，仅对新会话生效", activeSessions);
      if (!window.confirm(message)) return;
    }
    const targetVersion = view.requestTargetVersion;
    requestedUpdateKindsRef.current.add(kind);
    setStartingUpdate(kind);
    try {
      await rpc<RuntimeUpdateState>("runtime.update", {
        runtime: kind,
        action,
        ...(targetVersion ? { targetVersion } : {}),
      });
    } catch {
      requestedUpdateKindsRef.current.delete(kind);
    } finally {
      setStartingUpdate((current) => current === kind ? null : current);
    }
  }

  async function cancelUpdate(kind: RuntimeKind) {
    setCancellingUpdate(kind);
    try {
      await rpc<RuntimeUpdateState>("runtime.update.cancel", { runtime: kind });
    } catch {
      // The RPC client displays the error.
    } finally {
      setCancellingUpdate((current) => current === kind ? null : current);
    }
  }

  const selectedVersion = formatVersion(base?.version);
  const selectedSubtitle = selected
    ? [selectedVersion, selected.authStatus === "authentication_required"
      ? null : t("{0} 个模型", selectedModels.length)].filter(Boolean).join(" · ")
    : undefined;

  return (
    <SettingsPage
      wide
      title={t("运行时与账号")}
      subtitle={t("检查模型和登录状态。在 Agent 库为不同 Agent 指定账号。")}
    >
      {selected && base ? (
        <SettingsEntityPanel
          listLabel={t("运行时列表")}
          items={runtimes.map((runtime) => {
            const version = formatVersion(runtime.version);
            const configEnabled = bootstrap?.settings.runtimeConfig?.[runtime.kind]?.enabled;
            const enabled = configEnabled != null ? configEnabled !== false : runtimeEnabled(runtime);
            const status = runtimeDisplayStatus(runtime, enabled);
            const mergedModels = mergeCustomModels(
              runtime.models,
              bootstrap?.settings.runtimeConfig?.[runtime.kind]?.customModels,
            );
            const hasUpdate = enabled && runtimeUpdateView(
              runtime,
              checks[runtime.kind],
              runtimeUpdates?.[runtime.kind],
            ).updateAvailable;
            return {
              id: runtime.kind,
              name: runtimeLabel[runtime.kind],
              subtitle: [version, mergedModels.length || !version ? t("{0} 个模型", mergedModels.length) : null]
                .filter(Boolean).join(" · "),
              icon: (
                <span className="runtime-row-icon" data-runtime-disabled={enabled ? undefined : ""}>
                  <RuntimeIcon runtime={runtime.kind} size={20} />
                </span>
              ),
              badge: (
                <span className="runtime-row-badges">
                  {hasUpdate ? (
                    <span className="runtime-update-badge" data-tooltip={t("有可用更新")}>{t("有更新")}</span>
                  ) : null}
                  <SettingsStatus tone={status.tone}>{t(status.label)}</SettingsStatus>
                </span>
              ),
            };
          })}
          selectedId={selected.kind}
          onSelect={selectRuntime}
          title={runtimeLabel[selected.kind]}
          subtitle={selectedSubtitle}
          action={selectedStatus ? (
            <div className="runtime-heading-actions">
              <SettingsStatus tone={selectedStatus.tone}>{t(selectedStatus.label)}</SettingsStatus>
              <label className="runtime-enable-toggle">
                <ToggleSwitch
                  checked={selectedEnabled}
                  disabled={offline || togglingEnabled}
                  aria-label={t("启用 {0}", runtimeLabel[selected.kind])}
                  onChange={(checked) => void toggleEnabled(selected.kind, checked)}
                />
                <span>{t("启用")}</span>
              </label>
              <button
                type="button"
                className="ghost-button"
                disabled={offline || detectingKind === selected.kind || signingIn}
                onClick={() => void detectOne(selected.kind, account?.id ?? null)}
              >
                <RefreshCwIcon
                  size={14}
                  aria-hidden="true"
                  className={detectingKind === selected.kind ? "runtime-spin" : undefined}
                />
                {detectingKind === selected.kind ? t("检测中…") : t("重新检测")}
              </button>
            </div>
          ) : undefined}
        >
          <RuntimeDiagnostics key={base.kind} runtime={base} />
          <RuntimeUpdateCard
            runtime={base}
            check={check}
            checking={checkingKind === selected.kind}
            updateState={updateState}
            starting={startingUpdate === selected.kind}
            cancelling={cancellingUpdate === selected.kind}
            activeSessions={activeSessions}
            disabled={offline || !selectedEnabled}
            installTip={runtimeRegistration(base.kind)?.installTip}
            onCheck={() => void checkUpdate(selected.kind, { force: true, announce: true })}
            onApply={() => void runUpdate(base.kind)}
            onCancel={() => void cancelUpdate(selected.kind)}
            onOpenPath={openLocalPath}
            onFocusPath={() => {
              pathInputRef.current?.focus();
              pathInputRef.current?.scrollIntoView({ block: "center", behavior: "smooth" });
            }}
            onCopy={copy}
          />

          {supportsAccountIsolation(runtimeCapabilities(selected.kind, runtimes, accounts)) ? (
            <div className="settings-entity-block codex-account-block">
              <div className="account-identity">
                <h3>{t("Codex 账号")}</h3>
                <CodexAccountSelect value={account?.id ?? ""} showAdd disabled={removing}
                  onChange={(id) => {
                    if (id === (account?.id ?? "")) return;
                    if (anyDirty && !window.confirm(t("当前存在未保存的修改，切换账号后将丢失。确定切换吗？"))) return;
                    setDirtySections({});
                    setAccountId(id);
                  }} />
                {account ? (
                  <button type="button" className="catalog-refresh" disabled={removing || offline || linked || signingIn}
                    aria-label={t("移除账号")} data-tooltip={linked ? t("仍有关联的 Agent 或会话") : t("移除账号")} onClick={() => void removeAccount()}>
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

          <RuntimeAccess
            key={"auth-" + selected.kind + (account?.id ?? "")}
            runtime={selected}
            accountId={account?.id}
            accountName={account?.name}
            config={selectedConfig}
            auth={auth[selected.kind]}
            disabled={offline || detectingKind === selected.kind || removing}
            detect={async () => { await detectOne(selected.kind, account?.id ?? null); }}
            showBinaryPath={false}
            onDirtyChange={markAuthDirty}
          />

          {selected.kind === "dsh" ? (
            <section className="settings-entity-block runtime-dsh-block">
              <div className="runtime-section-head">
                <div>
                  <h3>{t("DSH 凭证")}</h3>
                  <p className="settings-row-meta">{t("DSH 使用本机 ~/.dsh 凭证；如未检测到，请先在终端完成 DSH 登录。")}</p>
                </div>
                <div className="runtime-section-actions">
                  <SettingsStatus tone={selected.loggedIn ? "ok" : "warn"}>
                    {selected.loggedIn ? t("已检测到凭证") : t("未检测到凭证")}
                  </SettingsStatus>
                  <button
                    type="button"
                    className="ghost-button"
                    disabled={!dshDir || !window.agenta?.openPath}
                    data-tooltip={dshDir ? t("打开配置目录") : t("无法定位 ~/.dsh 目录")}
                    onClick={() => { if (dshDir) void openLocalPath(dshDir); }}
                  >
                    <FolderOpenIcon size={14} aria-hidden="true" />
                    {t("打开配置目录")}
                  </button>
                </div>
              </div>
              <code className="runtime-binary-path">~/.dsh/.credentials.yaml</code>
            </section>
          ) : null}

          <RuntimeModelsSection
            key={"models-" + selected.kind + (account?.id ?? "")}
            runtime={selected}
            config={selectedConfig}
            disabled={offline || detectingKind === selected.kind || removing}
            detecting={detectingKind === selected.kind}
            onRefresh={() => void detectOne(selected.kind, account?.id ?? null)}
            onSaveCustomModels={(models) => saveCustomModels(selected.kind, models)}
            onDirtyChange={markModelsDirty}
          />

          <RuntimeAdvancedSection
            key={selected.kind}
            runtime={selected}
            config={selectedConfig}
            savedEnv={selectedEnv}
            savedSensitiveKeys={selectedSensitiveKeys}
            disabled={offline || detectingKind === selected.kind || signingIn}
            onSaveBinaryPath={(value) => saveBinaryPath(selected.kind, value)}
            onSaveEnv={(vars, sensitiveKeys) => saveRuntimeEnv(selected.kind, vars, sensitiveKeys)}
            onCopy={copy}
            onOpenPath={(target) => void openLocalPath(target)}
            onDirtyChange={markAdvancedDirty}
            pathInputRef={pathInputRef}
          />
        </SettingsEntityPanel>
      ) : (
        <div className="settings-panel">
          <p className="settings-empty">{t("暂无运行时信息")}</p>
        </div>
      )}
    </SettingsPage>
  );
}
