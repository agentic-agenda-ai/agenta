import { useEffect, useRef, useState, type ReactNode } from "react";
import {
  CopyIcon,
  DownloadIcon,
  ExternalLinkIcon,
  FolderOpenIcon,
  RefreshCwIcon,
} from "lucide-react";
import { t } from "../lib/i18n";
import type { RuntimeInfo, RuntimeUpdateCheck, RuntimeUpdateState } from "../protocol";
import {
  appBundleOf,
  directoryOf,
  formatVersion,
  installSourceText,
  redactSensitiveText,
  updateCapabilityText,
  updatePhaseText,
} from "./runtimeViewUtils";
import { runtimeUpdateView } from "./runtimeUpdateModel";

type InstallTip = { message: string; command?: string };

export function RuntimeUpdateCard({
  runtime,
  check,
  checking,
  updateState,
  starting,
  cancelling,
  activeSessions,
  disabled,
  installTip,
  onCheck,
  onApply,
  onCancel,
  onOpenPath,
  onFocusPath,
  onCopy,
}: {
  runtime: RuntimeInfo;
  check?: RuntimeUpdateCheck;
  checking: boolean;
  updateState?: RuntimeUpdateState;
  starting: boolean;
  cancelling: boolean;
  activeSessions: number;
  disabled: boolean;
  installTip?: InstallTip;
  onCheck: () => void;
  onApply: () => void;
  onCancel: () => void;
  onOpenPath: (target: string, reveal?: boolean) => void;
  onFocusPath: () => void;
  onCopy: (text: string, confirmation: string) => void;
}) {
  const [logsOpen, setLogsOpen] = useState(true);
  const logsRef = useRef<HTMLPreElement>(null);
  const view = runtimeUpdateView(runtime, check, updateState);
  const {
    capability,
    source,
    updatable,
    manualProtected,
    needsRepair,
    canRepair,
    canManage,
    manageTargetVersion,
    updateAvailable,
    upToDate,
    checkError,
    staleCheck,
    showProgress: showUpdateProgress,
  } = view;
  const installed = runtime.available;
  const latestLabel = formatVersion(view.latestVersion) ?? undefined;
  const currentLabel = formatVersion(runtime.version) ?? undefined;
  const manageTargetLabel = formatVersion(manageTargetVersion) ?? manageTargetVersion ?? undefined;
  const phase = updateState?.phase;
  const updating = phase === "checking" || phase === "updating" || phase === "verifying";
  const busy = updating || starting;
  const disabledRuntime = runtime.enabled === false;
  const logs = updateState?.logs ?? [];
  const remote = Boolean(window.agenta?.remoteId);
  const canReveal = !remote && Boolean(window.agenta?.openPath) && Boolean(runtime.path);
  const appPath = appBundleOf(runtime.path);
  const openTarget = appPath ?? directoryOf(runtime.path ?? "");
  const showProgress = starting || showUpdateProgress;
  const failureDetail = redactSensitiveText(t(runtime.detail));
  const diagnosticError = runtime.diagnosticError ? redactSensitiveText(runtime.diagnosticError) : "";
  const failureReason = diagnosticError || failureDetail;
  const showFailureDetail = Boolean(needsRepair && failureDetail && failureDetail !== failureReason);
  const checkErrorMessage = checkError ? redactSensitiveText(checkError) : null;

  useEffect(() => {
    if (updating) setLogsOpen(true);
  }, [updating]);

  useEffect(() => {
    if (logsOpen && logsRef.current) {
      logsRef.current.scrollTop = logsRef.current.scrollHeight;
    }
  }, [logs.length, logsOpen]);

  const checkButton = (
    <button
      type="button"
      className="ghost-button runtime-update-check"
      disabled={disabled || checking || busy}
      aria-busy={checking}
      onClick={onCheck}
    >
      <RefreshCwIcon size={14} aria-hidden="true" className={checking ? "runtime-spin" : undefined} />
      {checking ? t("检查中…") : t("检查更新")}
    </button>
  );

  const pathLine = runtime.path ? (
    <div className="runtime-path-line">
      <code className="runtime-path-value">{runtime.path}</code>
      <button
        type="button"
        className="ghost-button runtime-icon-button"
        aria-label={t("复制路径")}
        data-tooltip={t("复制路径")}
        onClick={() => onCopy(runtime.path ?? "", "已复制路径")}
      >
        <CopyIcon size={14} aria-hidden="true" />
      </button>
      {canReveal ? (
        <button
          type="button"
          className="ghost-button runtime-icon-button"
          aria-label={t("在 Finder 中显示")}
          data-tooltip={t("在 Finder 中显示")}
          onClick={() => { if (runtime.path) onOpenPath(runtime.path, true); }}
        >
          <FolderOpenIcon size={14} aria-hidden="true" />
        </button>
      ) : null}
    </div>
  ) : (
    <p className="settings-row-meta runtime-path-missing">{t("尚未检测到可执行文件路径")}</p>
  );

  let actions: ReactNode = null;
  if (canManage) {
    actions = (
      <>
        <p className="settings-row-meta runtime-manage-hint">
          {t("在 Agenta 托管目录独立安装，不改动原安装。")}
          {manageTargetLabel ? ` ${t("目标版本 {0}", manageTargetLabel)}` : ""}
        </p>
        {activeSessions > 0 ? (
          <p className="settings-row-meta runtime-update-guard">
            {t("当前有 {0} 个会话正在运行，切换到 Agenta 托管不会中断当前会话，仅对新会话生效", activeSessions)}
          </p>
        ) : null}
        <div className="runtime-update-actions">
          <button type="button" className="primary-button" disabled={disabled || busy} onClick={onApply}>
            <DownloadIcon size={14} aria-hidden="true" />
            {t("切换到 Agenta 托管")}
          </button>
        </div>
      </>
    );
  } else if (canRepair || updateAvailable || (!installed && updatable && !manualProtected)) {
    const label = canRepair ? t("修复安装")
      : updateAvailable ? t("更新到 {0}", latestLabel ?? "")
      : capability === "auto_managed" ? t("安装到 Agenta 托管目录") : t("安装");
    actions = (
      <>
        {activeSessions > 0 && (canRepair || updateAvailable) ? (
          <p className="settings-row-meta runtime-update-guard">
            {t("当前有 {0} 个会话正在运行，更新不会中断当前会话，仅对新会话生效", activeSessions)}
          </p>
        ) : null}
        <div className="runtime-update-actions">
          <button type="button" className="primary-button" disabled={disabled || busy} onClick={onApply}>
            <DownloadIcon size={14} aria-hidden="true" />
            {label}
          </button>
        </div>
      </>
    );
  } else if (!installed || needsRepair || manualProtected || capability === "app_external") {
    const hint = manualProtected
      ? needsRepair || !installed
        ? t("此路径由手动配置，Agenta 不会自动覆盖。请修复原安装，或更换可执行文件路径。")
        : t("请手动更新，Agenta 不会覆盖此路径")
      : !installed && installTip ? t(installTip.message)
      : capability === "app_external" ? t("该运行时来自外部安装，当前不会自动更新。")
      : t("请先手动安装此运行时，或在下方指定可执行文件路径。");
    actions = (
      <>
        <p className="settings-row-meta">{hint}</p>
        <div className="runtime-update-actions">
          {manualProtected || !installed ? (
            <button type="button" className="ghost-button" disabled={disabled} onClick={onFocusPath}>
              {t("自定义路径")}
            </button>
          ) : null}
          {openTarget && !disabled && !remote && window.agenta?.openPath ? (
            <button type="button" className="ghost-button" onClick={() => onOpenPath(openTarget)}>
              <ExternalLinkIcon size={14} aria-hidden="true" />
              {appPath ? t("打开所在应用") : t("打开所在目录")}
            </button>
          ) : null}
        </div>
      </>
    );
  } else if (upToDate) {
    actions = <p className="settings-row-meta runtime-up-to-date">{t("已是最新版本")}</p>;
  } else if (check && !staleCheck && !latestLabel && updatable && !manualProtected) {
    actions = <p className="settings-row-meta runtime-up-to-date">{t("未获取到最新版本")}</p>;
  }

  return (
    <section className="settings-entity-block runtime-update-card">
      <div className="runtime-section-head">
        <div>
          <h3>{t("安装、来源与更新")}</h3>
          <p className="settings-row-meta">{t("查看当前版本、安装来源和可用更新。")}</p>
        </div>
        <div className="runtime-section-actions">{checkButton}</div>
      </div>

      <div className="runtime-version-grid">
        <div className="runtime-metric">
          <span className="runtime-metric-label">{t("当前版本")}</span>
          <strong>{currentLabel ?? (needsRepair || installed ? t("未知") : t("未安装"))}</strong>
        </div>
        <div className="runtime-metric">
          <span className="runtime-metric-label">{t("最新版本")}</span>
          <strong>{latestLabel ?? "—"}</strong>
        </div>
        <div className="runtime-metric">
          <span className="runtime-metric-label">{t("安装来源")}</span>
          <span className="runtime-source-tag">{installSourceText(source) ?? t("未识别")}</span>
        </div>
        <div className="runtime-metric">
          <span className="runtime-metric-label">{t("更新方式")}</span>
          <span>{updateCapabilityText(capability, source) ?? "—"}</span>
        </div>
      </div>

      <div className="runtime-check-meta">
        {check?.checkedAt && !staleCheck ? (
          <span className="settings-row-meta">{t("上次检查 {0}", new Date(check.checkedAt).toLocaleString())}</span>
        ) : null}
        {updateAvailable ? <span className="runtime-update-available">{t("有可用更新")}</span> : null}
      </div>

      {checkErrorMessage ? (
        <p role="alert" className="runtime-update-error">{checkErrorMessage}</p>
      ) : null}

      {needsRepair ? (
        <div className="runtime-broken-summary">
          <p className="runtime-broken-title">{t("安装已损坏")}</p>
          {showFailureDetail ? <p className="settings-row-meta">{failureDetail}</p> : null}
          {failureReason ? <p role="alert" className="runtime-diagnostic-error">{failureReason}</p> : null}
        </div>
      ) : null}

      {disabledRuntime ? (
        <p className="settings-row-meta runtime-update-guard">
          {t("运行时已停用；启用后可检查更新、安装或更新。")}
        </p>
      ) : null}

      {pathLine}
      {actions}

      {showProgress ? (
        <div className="runtime-update-progress" data-phase={phase ?? "updating"} aria-live="polite">
          <div className="runtime-update-progress-head">
            <span className="runtime-update-phase" data-phase={phase ?? "updating"}>
              {updatePhaseText(phase ?? "updating")}
            </span>
            {updateState?.targetVersion ? (
              <span className="settings-row-meta">
                {t("目标版本 {0}", formatVersion(updateState.targetVersion) ?? updateState.targetVersion)}
              </span>
            ) : null}
            {updating ? (
              <button
                type="button"
                className="ghost-button"
                disabled={disabled || cancelling}
                onClick={onCancel}
              >
                {cancelling ? t("取消中…") : t("取消")}
              </button>
            ) : null}
            {logs.length > 0 ? (
              <button
                type="button"
                className="ghost-button runtime-logs-toggle"
                aria-expanded={logsOpen}
                onClick={() => setLogsOpen((value) => !value)}
              >
                {logsOpen ? t("收起日志") : t("查看日志")}（{logs.length}）
              </button>
            ) : null}
          </div>
          {updateState?.error ? (
            <p role="alert" className="runtime-update-error">{redactSensitiveText(updateState.error)}</p>
          ) : null}
          {logs.length > 0 && logsOpen ? (
            <pre className="runtime-update-logs" ref={logsRef}>
              {logs.map((line) => redactSensitiveText(line)).join("\n")}
            </pre>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
