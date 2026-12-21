import { useEffect, useRef, useState, type ReactNode } from "react";
import {
  CopyIcon,
  DownloadIcon,
  ExternalLinkIcon,
  FolderOpenIcon,
  RefreshCwIcon,
  TerminalIcon,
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
  onInstall,
  onUpdate,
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
  onInstall: () => void;
  onUpdate: () => void;
  onCancel: () => void;
  onOpenPath: (target: string) => void;
  onFocusPath: () => void;
  onCopy: (text: string, confirmation: string) => void;
}) {
  const [logsOpen, setLogsOpen] = useState(true);
  const logsRef = useRef<HTMLPreElement>(null);
  const capability = runtime.updateCapability ?? check?.updateCapability ?? null;
  const source = runtime.installSource ?? check?.installSource ?? null;
  const installed = runtime.available;
  const latestLabel = formatVersion(check?.latestVersion) ?? check?.latestVersion ?? undefined;
  const currentLabel = formatVersion(runtime.version ?? check?.currentVersion) ?? undefined;
  const updateAvailable = Boolean(check?.updateAvailable && latestLabel);
  const updatableCapability = capability === "auto_managed" || capability === "package_manager";
  const upToDate = check?.updateAvailable === false && updatableCapability && Boolean(check?.latestVersion);
  const phase = updateState?.phase;
  const updating = phase === "checking" || phase === "updating" || phase === "verifying";
  const busy = updating || starting;
  const disabledRuntime = runtime.enabled === false;
  const logs = updateState?.logs ?? [];
  const command = check?.command ?? installTip?.command;
  const remote = Boolean(window.agenta?.remoteId);
  const canReveal = !remote && Boolean(window.agenta?.openPath) && Boolean(runtime.path);
  const appPath = appBundleOf(runtime.path);
  const openTarget = appPath ?? directoryOf(runtime.path ?? "");
  const showProgress = starting || Boolean(updateState && (
    updateState.phase !== "idle" || logs.length > 0 || Boolean(updateState.error)
  ));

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
          onClick={() => {
            const directory = directoryOf(runtime.path ?? "");
            if (directory) onOpenPath(directory);
          }}
        >
          <FolderOpenIcon size={14} aria-hidden="true" />
        </button>
      ) : null}
    </div>
  ) : (
    <p className="settings-row-meta runtime-path-missing">{t("尚未检测到可执行文件路径")}</p>
  );

  const commandLine = command ? (
    <div className="runtime-command-line">
      <TerminalIcon size={14} aria-hidden="true" />
      <code>{command}</code>
      <button
        type="button"
        className="ghost-button runtime-icon-button"
        aria-label={t("复制命令")}
        data-tooltip={t("复制命令")}
        onClick={() => onCopy(command, "已复制命令")}
      >
        <CopyIcon size={14} aria-hidden="true" />
      </button>
    </div>
  ) : null;

  let actions: ReactNode = null;
  if (!installed) {
    if (capability === "auto_managed") {
      actions = (
        <div className="runtime-update-actions">
          <button
            type="button"
            className="primary-button"
            disabled={disabled || busy}
            onClick={onInstall}
          >
            <DownloadIcon size={14} aria-hidden="true" />
            {t("安装到 Agenta 托管目录")}
          </button>
        </div>
      );
    } else if (capability === "package_manager") {
      actions = (
        <>
          <div className="runtime-update-actions">
            <button
              type="button"
              className="primary-button"
              disabled={disabled || busy}
              onClick={onInstall}
            >
              <DownloadIcon size={14} aria-hidden="true" />
              {t("安装")}
            </button>
          </div>
          {commandLine}
        </>
      );
    } else {
      actions = (
        <>
          <p className="settings-row-meta">
            {installTip ? t(installTip.message) : t("请先手动安装此运行时，或在下方指定可执行文件路径。")}
          </p>
          {commandLine}
          {capability === "app_external" || capability === "manual" ? (
            <div className="runtime-update-actions">
              <button type="button" className="ghost-button" onClick={onFocusPath}>
                {t("自定义路径")}
              </button>
            </div>
          ) : null}
        </>
      );
    }
  } else if (updateAvailable) {
    if (capability === "auto_managed" || capability === "package_manager") {
      actions = (
        <>
          {activeSessions > 0 ? (
            <p className="settings-row-meta runtime-update-guard">
              {t("当前有 {0} 个会话正在运行，更新不会中断当前会话，仅对新会话生效", activeSessions)}
            </p>
          ) : null}
          <div className="runtime-update-actions">
            <button
              type="button"
              className="primary-button"
              disabled={disabled || busy}
              onClick={onUpdate}
            >
              <DownloadIcon size={14} aria-hidden="true" />
              {t("更新到 {0}", latestLabel ?? "")}
            </button>
          </div>
          {capability === "package_manager" ? commandLine : null}
        </>
      );
    } else {
      actions = (
        <>
          <p className="settings-row-meta">
            {check?.hint ? redactSensitiveText(check.hint) : t("该运行时由外部应用管理，请在对应应用中更新后重新检测。")}
          </p>
          <div className="runtime-update-actions">
            {openTarget && !disabled && !remote && window.agenta?.openPath ? (
              <button type="button" className="ghost-button" onClick={() => onOpenPath(openTarget)}>
                <ExternalLinkIcon size={14} aria-hidden="true" />
                {appPath ? t("打开所在应用") : t("打开所在目录")}
              </button>
            ) : null}
          </div>
          {commandLine}
        </>
      );
    }
  } else if (upToDate) {
    actions = <p className="settings-row-meta runtime-up-to-date">{t("已是最新版本")}</p>;
  } else if ((capability === "app_external" || capability === "manual") && check?.hint) {
    actions = <p className="settings-row-meta">{redactSensitiveText(check.hint)}</p>;
  } else if (check && !check.latestVersion && updatableCapability) {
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
          <strong>{currentLabel ?? (installed ? t("未知") : t("未安装"))}</strong>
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
          <span>{updateCapabilityText(capability) ?? "—"}</span>
        </div>
      </div>

      <div className="runtime-check-meta">
        {check?.checkedAt ? (
          <span className="settings-row-meta">{t("上次检查 {0}", new Date(check.checkedAt).toLocaleString())}</span>
        ) : null}
        {check?.updateAvailable ? <span className="runtime-update-available">{t("有可用更新")}</span> : null}
      </div>

      {check?.error ? (
        <p role="alert" className="runtime-update-error">{redactSensitiveText(check.error)}</p>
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
