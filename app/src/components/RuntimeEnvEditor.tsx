import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { EyeIcon, EyeOffIcon, LockIcon, PlusIcon, XIcon } from "lucide-react";
import { t } from "../lib/i18n";
import type { RuntimeKind } from "../protocol";
import { isSensitiveEnvKey } from "./runtimeViewUtils";

const RESERVED_ENV_KEYS = new Set([
  "AGENTA_RUNTIME_BINARY",
  "AGENTA_HOME",
  "AGENTA_SESSION_ID",
  "AGENTA_PORT",
  "AGENTA_AUTH_TOKEN",
  "DSH_HOME",
  "CODEX_HOME",
  "ELECTRON_RUN_AS_NODE",
]);

type EnvRow = { id: number; key: string; value: string; reveal: boolean; sensitive: boolean };

function rowsFromMap(
  env: Record<string, string | undefined> | undefined,
  sensitiveKeys: readonly string[],
  nextId: () => number,
): EnvRow[] {
  if (!env) return [];
  const explicit = new Set(sensitiveKeys.map((key) => key.trim()).filter(Boolean));
  return Object.entries(env)
    .filter((entry): entry is [string, string] => typeof entry[1] === "string" && entry[1] !== "")
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, value]) => ({
      id: nextId(),
      key,
      value,
      reveal: false,
      sensitive: explicit.has(key),
    }));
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

export function RuntimeEnvEditor({
  runtime,
  savedEnv,
  savedSensitiveKeys,
  disabled,
  onSave,
  onDirtyChange,
}: {
  runtime: RuntimeKind;
  savedEnv: Record<string, string | undefined> | undefined;
  savedSensitiveKeys?: string[];
  disabled: boolean;
  onSave: (vars: Record<string, string>, sensitiveKeys: string[]) => Promise<void>;
  onDirtyChange?: (dirty: boolean) => void;
}) {
  const seqRef = useRef(1);
  const nextId = () => seqRef.current++;
  const savedCanonical = useMemo(() => canonicalEnvMap(savedEnv), [savedEnv]);
  const savedSensitiveCanonical = useMemo(
    () => [...new Set((savedSensitiveKeys ?? []).map((key) => key.trim()).filter((key) => key && Object.hasOwn(savedCanonical, key)))].sort(),
    [savedSensitiveKeys, savedCanonical],
  );
  const savedSignature = JSON.stringify(savedCanonical);
  const savedSensitiveSignature = JSON.stringify(savedSensitiveCanonical);
  const [rows, setRows] = useState<EnvRow[]>(() => rowsFromMap(savedCanonical, savedSensitiveCanonical, nextId));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const dirtyCallback = useRef(onDirtyChange);
  dirtyCallback.current = onDirtyChange;

  useEffect(() => {
    setRows(rowsFromMap(savedCanonical, savedSensitiveCanonical, nextId));
    setError(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [runtime, savedSignature, savedSensitiveSignature]);

  const busy = saving || disabled;
  const parsedPreview = validateEnvRows(rows);
  const hasBlank = rows.some((row) => !row.key.trim() && !row.value.trim());
  const currentSensitive = parsedPreview.ok
    ? [...new Set(rows
      .filter((row) => row.sensitive && Object.hasOwn(parsedPreview.vars, row.key.trim()))
      .map((row) => row.key.trim()))].sort()
    : [];
  const dirty = !parsedPreview.ok || hasBlank
    || !sameEnvMap(parsedPreview.vars, savedCanonical)
    || JSON.stringify(currentSensitive) !== savedSensitiveSignature;
  const hasSaved = Object.keys(savedCanonical).length > 0;
  const hasProxyKey = rows.some((row) => row.key.trim().toUpperCase() === "HTTPS_PROXY");

  useLayoutEffect(() => {
    dirtyCallback.current?.(dirty);
  }, [dirty]);

  useEffect(() => () => dirtyCallback.current?.(false), []);

  function addVariable(key = "", value = "") {
    setError(null);
    setRows((current) => [...current, { id: nextId(), key, value, reveal: false, sensitive: false }]);
  }

  function applyProxyTemplate() {
    setError(null);
    setRows((current) => {
      const next = current.filter((row) => row.key.trim() !== "" || row.value.trim() !== "");
      if (!next.some((row) => row.key.trim().toUpperCase() === "HTTPS_PROXY")) {
        next.push({ id: nextId(), key: "HTTPS_PROXY", value: "http://127.0.0.1:17890", reveal: false, sensitive: false });
      }
      if (!next.some((row) => row.key.trim().toUpperCase() === "NO_PROXY")) {
        next.push({ id: nextId(), key: "NO_PROXY", value: "127.0.0.1,localhost,::1", reveal: false, sensitive: false });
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
      const sensitiveKeys = rows
        .filter((row) => row.sensitive && Object.hasOwn(validated.vars, row.key.trim()))
        .map((row) => row.key.trim())
        .sort();
      await onSave(validated.vars, [...new Set(sensitiveKeys)]);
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
      await onSave({}, []);
      setRows([]);
    } catch {
      // handled by rpc
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="runtime-env-editor">
      <div className="runtime-section-head">
        <div>
          <h4>{t("环境变量与代理")}</h4>
          <p className="settings-row-meta">
            {t("仅对当前运行时生效；保存后会自动重新检测，新会话立即生效。")}
          </p>
          <p className="settings-row-meta">
            {t("含 KEY/TOKEN/SECRET/PASSWORD/AUTH 的变量默认以密码掩码显示，可点击眼睛按钮查看。")}
          </p>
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
          {rows.map((row) => {
            const autoSensitive = isSensitiveEnvKey(row.key, []);
            const masked = autoSensitive || row.sensitive;
            const sensitivePressed = row.sensitive || autoSensitive;
            const inputType = masked && !row.reveal ? "password" : "text";
            return (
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
                <div className="runtime-env-value">
                  <input
                    className="text-input runtime-env-input"
                    type={inputType}
                    aria-label={t("环境变量值")}
                    placeholder="http://127.0.0.1:17890"
                    value={row.value}
                    disabled={busy}
                    spellCheck={false}
                    autoCapitalize="off"
                    autoComplete="off"
                    onChange={(event) => {
                      const value = event.target.value;
                      setError(null);
                      setRows((current) => current.map((item) => item.id === row.id ? { ...item, value } : item));
                    }}
                  />
                  {masked ? (
                    <button
                      type="button"
                      className="ghost-button runtime-icon-button runtime-env-eye"
                      aria-label={row.reveal ? t("隐藏环境变量值") : t("显示环境变量值")}
                      aria-pressed={row.reveal}
                      data-tooltip={row.reveal ? t("隐藏环境变量值") : t("显示环境变量值")}
                      disabled={busy}
                      onClick={() => setRows((current) => current.map((item) => item.id === row.id ? { ...item, reveal: !item.reveal } : item))}
                    >
                      {row.reveal ? <EyeOffIcon size={14} aria-hidden="true" /> : <EyeIcon size={14} aria-hidden="true" />}
                    </button>
                  ) : null}
                </div>
                <div className="runtime-env-actions-group">
                  <button
                    type="button"
                    className="ghost-button runtime-icon-button runtime-env-sensitive"
                    aria-label={autoSensitive
                      ? t("默认敏感变量")
                      : sensitivePressed ? t("取消敏感标记") : t("标记为敏感")}
                    aria-pressed={sensitivePressed}
                    data-tooltip={autoSensitive
                      ? t("变量名包含敏感关键字，默认掩码")
                      : sensitivePressed ? t("取消敏感标记") : t("标记为敏感")}
                    disabled={busy || autoSensitive}
                    onClick={() => setRows((current) => current.map((item) => item.id === row.id ? { ...item, sensitive: !item.sensitive } : item))}
                  >
                    <LockIcon size={14} aria-hidden="true" />
                  </button>
                  <button
                    className="ghost-button runtime-icon-button runtime-kv-remove"
                    type="button"
                    aria-label={t("移除变量")}
                    data-tooltip={t("移除变量")}
                    disabled={busy}
                    onClick={() => {
                      setError(null);
                      setRows((current) => current.filter((item) => item.id !== row.id));
                    }}
                  >
                    <XIcon className="size-3.5" aria-hidden="true" />
                  </button>
                </div>
              </div>
            );
          })}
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
