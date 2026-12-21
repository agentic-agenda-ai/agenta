import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { CopyIcon, FolderOpenIcon } from "lucide-react";
import { t } from "../lib/i18n";
import type { RuntimeInfo, RuntimeSettings } from "../protocol";
import { RuntimeEnvEditor } from "./RuntimeEnvEditor";
import {
  directoryOf,
  envDiagnosticSummary,
  formatVersion,
  installSourceText,
  proxySummary,
  redactSensitiveText,
  runtimeDisplayStatus,
  updateCapabilityText,
} from "./runtimeViewUtils";

export function RuntimeAdvancedSection({
  runtime,
  config,
  savedEnv,
  savedSensitiveKeys,
  disabled,
  onSaveBinaryPath,
  onSaveEnv,
  onCopy,
  onOpenPath,
  onDirtyChange,
  pathInputRef,
}: {
  runtime: RuntimeInfo;
  config?: RuntimeSettings;
  savedEnv?: Record<string, string | undefined>;
  savedSensitiveKeys?: string[];
  disabled: boolean;
  onSaveBinaryPath: (value: string) => Promise<void>;
  onSaveEnv: (vars: Record<string, string>, sensitiveKeys: string[]) => Promise<void>;
  onCopy: (text: string, confirmation: string) => void;
  onOpenPath: (target: string) => void;
  onDirtyChange?: (dirty: boolean) => void;
  pathInputRef?: RefObject<HTMLInputElement | null>;
}) {
  const savedPath = config?.binaryPath ?? "";
  const [path, setPath] = useState(savedPath);
  const [savingPath, setSavingPath] = useState(false);
  const [envDirty, setEnvDirty] = useState(false);
  const dirtyCallback = useRef(onDirtyChange);
  dirtyCallback.current = onDirtyChange;
  const remote = Boolean(window.agenta?.remoteId);
  const canReveal = !remote && Boolean(window.agenta?.openPath) && Boolean(runtime.path);

  useEffect(() => {
    setPath(savedPath);
  }, [runtime.kind, savedPath]);

  const pathDirty = path.trim() !== savedPath.trim();
  const pathState = config?.binaryPath ? (runtime.path ? "override" : "invalid") : "auto";
  const pathStateLabel = pathState === "override"
    ? t("覆盖生效")
    : pathState === "invalid" ? t("路径失效") : t("自动探测");

  const envProxy = proxySummary(savedEnv, savedSensitiveKeys ?? []);
  const detail = redactSensitiveText(t(runtime.detail));
  const diagnosticError = runtime.diagnosticError ? redactSensitiveText(runtime.diagnosticError) : null;
  const showDiagnosticError = Boolean(diagnosticError && diagnosticError !== detail);
  const status = runtimeDisplayStatus(runtime);
  const diagnostics = [
    `runtime: ${runtime.kind}`,
    `name: ${runtime.name}`,
    `status: ${t(status.label)}`,
    `version: ${formatVersion(runtime.version) ?? "-"}`,
    `path: ${runtime.path ?? "-"}`,
    `installSource: ${installSourceText(runtime.installSource) ?? "-"}`,
    `updateCapability: ${updateCapabilityText(runtime.updateCapability, runtime.installSource) ?? "-"}`,
    `probeDurationMs: ${runtime.probeDurationMs ?? "-"}`,
    `checkedAt: ${runtime.checkedAt ?? "-"}`,
    `detail: ${detail}`,
    `diagnosticError: ${diagnosticError ?? "-"}`,
    `proxy: ${envProxy}`,
    `env:`,
    envDiagnosticSummary(savedEnv, savedSensitiveKeys ?? []),
  ].join("\n");

  const dirty = pathDirty || envDirty;
  useLayoutEffect(() => {
    dirtyCallback.current?.(dirty);
  }, [dirty]);
  useEffect(() => () => dirtyCallback.current?.(false), []);

  async function handleSavePath(value: string) {
    setSavingPath(true);
    try {
      await onSaveBinaryPath(value);
      setPath(value.trim());
    } catch {
      // The RPC client displays the error.
    } finally {
      setSavingPath(false);
    }
  }

  return (
    <section className="settings-entity-block runtime-advanced">
      <div className="runtime-section-head">
        <div>
          <h3>{t("高级配置与诊断")}</h3>
          <p className="settings-row-meta">{t("可执行文件路径、环境变量与连接诊断集中管理。")}</p>
        </div>
      </div>

      <div className="runtime-advanced-subsection runtime-binary-subsection">
        <div className="runtime-subsection-head">
          <h4>{t("可执行文件路径")}</h4>
          <span className="runtime-path-status" data-state={pathState}>{pathStateLabel}</span>
        </div>
        <div className="runtime-access-row">
          <input
            ref={pathInputRef}
            className="text-input"
            aria-label={t("可执行文件路径")}
            value={path}
            disabled={disabled || savingPath}
            placeholder={runtime.path || t("自动探测")}
            spellCheck={false}
            autoCapitalize="off"
            onChange={(event) => setPath(event.target.value)}
          />
          {!remote && window.agenta?.pickFile ? (
            <button
              type="button"
              className="ghost-button runtime-icon-button"
              disabled={disabled || savingPath}
              aria-label={t("选择可执行文件")}
              data-tooltip={t("选择可执行文件")}
              onClick={async () => {
                const file = await window.agenta?.pickFile?.();
                if (file) setPath(file);
              }}
            >
              <FolderOpenIcon size={15} aria-hidden="true" />
            </button>
          ) : null}
          {config?.binaryPath ? (
            <button
              type="button"
              className="ghost-button"
              disabled={disabled || savingPath}
              onClick={() => void handleSavePath("")}
            >
              {t("恢复自动")}
            </button>
          ) : null}
          <button
            type="button"
            className="ghost-button"
            disabled={disabled || savingPath || !pathDirty}
            onClick={() => void handleSavePath(path)}
          >
            {savingPath ? t("保存并检测中…") : t("保存并重新检测")}
          </button>
        </div>
        <div className="runtime-effective-path">
          <span className="runtime-metric-label">{t("实际生效路径")}</span>
          {runtime.path ? (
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
          )}
        </div>
      </div>

      <div className="runtime-advanced-subsection">
        <RuntimeEnvEditor
          runtime={runtime.kind}
          savedEnv={savedEnv}
          savedSensitiveKeys={savedSensitiveKeys}
          disabled={disabled}
          onSave={onSaveEnv}
          onDirtyChange={setEnvDirty}
        />
      </div>

      <div className="runtime-advanced-subsection runtime-diagnostics">
        <div className="runtime-subsection-head">
          <h4>{t("连接诊断")}</h4>
          <button
            type="button"
            className="ghost-button"
            onClick={() => onCopy(diagnostics, "已复制诊断信息")}
          >
            <CopyIcon size={14} aria-hidden="true" />
            {t("复制诊断信息")}
          </button>
        </div>
        <div className="settings-detail-text">{detail}</div>
        {showDiagnosticError ? (
          <p role="alert" className="runtime-diagnostic-error">{diagnosticError}</p>
        ) : null}
        <dl className="settings-data runtime-diagnostics-data">
          <dt>{t("探测耗时")}</dt>
          <dd>{runtime.probeDurationMs != null ? t("{0} ms", runtime.probeDurationMs) : "—"}</dd>
          <dt>{t("安装来源")}</dt>
          <dd>{installSourceText(runtime.installSource) ?? t("未识别")}</dd>
          <dt>{t("更新方式")}</dt>
          <dd>{updateCapabilityText(runtime.updateCapability, runtime.installSource) ?? "—"}</dd>
          <dt>{t("生效代理")}</dt>
          <dd>{envProxy}</dd>
          <dt>{t("上次检测")}</dt>
          <dd>{runtime.checkedAt ? new Date(runtime.checkedAt).toLocaleString() : "—"}</dd>
        </dl>
      </div>
    </section>
  );
}
