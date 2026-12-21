import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { PlusIcon, RefreshCwIcon, SearchIcon, XIcon, ZapIcon } from "lucide-react";
import { formatEffortLabel } from "../lib/format";
import { t } from "../lib/i18n";
import { matchesModel } from "../lib/model-favorites";
import type { CustomModelConfig, RuntimeInfo, RuntimeSettings } from "../protocol";
import { mergeCustomModels, redactSensitiveText, runtimeReady } from "./runtimeViewUtils";
import { SearchField } from "./SearchField";

type CustomRow = { id: number; modelId: string; name: string };

function canonicalCustomModels(models: readonly CustomModelConfig[] | null | undefined): Array<{ id: string; name: string }> {
  const result: Array<{ id: string; name: string }> = [];
  for (const model of models ?? []) {
    const id = model.id.trim();
    if (!id) continue;
    result.push({ id, name: (model.name ?? "").trim() });
  }
  return result;
}

function rowsFromModels(models: ReadonlyArray<{ id: string; name: string }>, nextId: () => number): CustomRow[] {
  return models.map((model) => ({ id: nextId(), modelId: model.id, name: model.name }));
}

function validateCustomRows(
  rows: readonly CustomRow[],
): { ok: true; models: Array<{ id: string; name: string }> } | { ok: false; error: string } {
  const models: Array<{ id: string; name: string }> = [];
  const seen = new Set<string>();
  for (const row of rows) {
    const id = row.modelId.trim();
    const name = row.name.trim();
    if (!id && !name) continue;
    if (!id) return { ok: false, error: t("存在未填写模型 ID 的自定义模型行。") };
    if (id.length > 512) return { ok: false, error: t("自定义模型 ID 过长。") };
    if (id.startsWith("-") || /\s/.test(id)) {
      return { ok: false, error: t("自定义模型 ID「{0}」不合法。", id) };
    }
    if (seen.has(id)) return { ok: false, error: t("存在重复的自定义模型 ID「{0}」。", id) };
    seen.add(id);
    models.push({ id, name });
  }
  return { ok: true, models };
}

function CustomModelsEditor({
  savedModels,
  disabled,
  onSave,
  onDirtyChange,
}: {
  savedModels: ReadonlyArray<{ id: string; name: string }>;
  disabled: boolean;
  onSave: (models: CustomModelConfig[]) => Promise<void>;
  onDirtyChange?: (dirty: boolean) => void;
}) {
  const seqRef = useRef(1);
  const nextId = () => seqRef.current++;
  const savedSignature = JSON.stringify(savedModels);
  const [rows, setRows] = useState<CustomRow[]>(() => rowsFromModels(savedModels, nextId));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const dirtyCallback = useRef(onDirtyChange);
  dirtyCallback.current = onDirtyChange;

  useEffect(() => {
    setRows(rowsFromModels(savedModels, nextId));
    setError(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [savedSignature]);

  const validation = validateCustomRows(rows);
  const hasBlank = rows.some((row) => !row.modelId.trim() && !row.name.trim());
  const dirty = !validation.ok || hasBlank
    || JSON.stringify(validation.ok ? validation.models : null) !== savedSignature;

  useLayoutEffect(() => {
    dirtyCallback.current?.(dirty);
  }, [dirty]);

  useEffect(() => () => dirtyCallback.current?.(false), []);

  const busy = saving || disabled;

  function addRow() {
    setError(null);
    setRows((current) => [...current, { id: nextId(), modelId: "", name: "" }]);
  }

  async function handleSave() {
    if (!validation.ok) {
      setError(validation.error);
      return;
    }
    setError(null);
    setSaving(true);
    try {
      await onSave(validation.models.map((model) => ({ id: model.id, name: model.name || null })));
    } catch {
      // The RPC client displays validation errors.
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="runtime-custom-models">
      <div className="runtime-section-head">
        <div>
          <h4>{t("自定义模型")}</h4>
          <p className="settings-row-meta">
            {t("手动补充企业网关或中转站的模型 ID；与实时目录重复时保留实时能力字段。")}
          </p>
        </div>
        <div className="runtime-section-actions">
          <button type="button" className="ghost-button" disabled={busy} onClick={addRow}>
            <PlusIcon size={14} aria-hidden="true" />
            {t("添加自定义模型")}
          </button>
        </div>
      </div>

      {rows.length > 0 ? (
        <div className="runtime-custom-model-list">
          {rows.map((row) => (
            <div className="runtime-custom-model-row" key={row.id}>
              <input
                className="text-input runtime-env-input"
                type="text"
                aria-label={t("模型 ID")}
                placeholder={t("模型 ID")}
                value={row.modelId}
                disabled={busy}
                spellCheck={false}
                autoCapitalize="off"
                onChange={(event) => {
                  const modelId = event.target.value;
                  setError(null);
                  setRows((current) => current.map((item) => item.id === row.id ? { ...item, modelId } : item));
                }}
              />
              <input
                className="text-input runtime-env-input"
                type="text"
                aria-label={t("显示名（可选）")}
                placeholder={t("显示名（可选）")}
                value={row.name}
                disabled={busy}
                spellCheck={false}
                autoCapitalize="off"
                onChange={(event) => {
                  const name = event.target.value;
                  setError(null);
                  setRows((current) => current.map((item) => item.id === row.id ? { ...item, name } : item));
                }}
              />
              <button
                type="button"
                className="ghost-button runtime-icon-button"
                aria-label={t("移除自定义模型")}
                data-tooltip={t("移除自定义模型")}
                disabled={busy}
                onClick={() => {
                  setError(null);
                  setRows((current) => current.filter((item) => item.id !== row.id));
                }}
              >
                <XIcon size={14} aria-hidden="true" />
              </button>
            </div>
          ))}
        </div>
      ) : (
        <p className="settings-row-meta runtime-kv-empty">{t("尚未添加自定义模型。")}</p>
      )}

      {error ? <p className="runtime-env-error">{error}</p> : null}

      <div className="settings-actions runtime-env-actions">
        <button
          type="button"
          className="primary-button"
          disabled={busy || !dirty}
          onClick={() => void handleSave()}
        >
          {saving ? t("保存中…") : t("保存自定义模型")}
        </button>
      </div>
    </div>
  );
}

export function RuntimeModelsSection({
  runtime,
  config,
  disabled,
  detecting,
  onRefresh,
  onSaveCustomModels,
  onDirtyChange,
}: {
  runtime: RuntimeInfo;
  config?: RuntimeSettings;
  disabled: boolean;
  detecting: boolean;
  onRefresh: () => void;
  onSaveCustomModels: (models: CustomModelConfig[]) => Promise<void>;
  onDirtyChange?: (dirty: boolean) => void;
}) {
  const [search, setSearch] = useState("");
  const savedModels = useMemo(() => canonicalCustomModels(config?.customModels), [config?.customModels]);
  const allModels = useMemo(
    () => mergeCustomModels(runtime.models, savedModels),
    [runtime.models, savedModels],
  );
  const models = useMemo(
    () => allModels.filter((model) => matchesModel(search, model.name, model.id, runtime.name)),
    [allModels, search, runtime.name],
  );
  return (
    <div className="settings-entity-block runtime-catalog">
      <div className="runtime-catalog-heading">
        <h3>{t("模型目录")}</h3>
        <span className="settings-row-meta" aria-live="polite">
          {runtime.authStatus === "authentication_required"
            ? null
            : search ? `${models.length} / ${allModels.length}` : allModels.length}
        </span>
        {runtime.modelSource === "live" ? <span className="runtime-source">{t("实时查询")}</span> : null}
        {runtime.modelSource === "cache" ? <span className="catalog-warning">{t("本地缓存")}</span> : null}
        <button
          type="button"
          className="catalog-refresh"
          aria-label={t("刷新模型")}
          aria-busy={detecting}
          disabled={disabled || detecting}
          onClick={onRefresh}
        >
          <RefreshCwIcon size={14} aria-hidden="true" />
          <span>{detecting ? t("正在刷新…") : t("刷新模型")}</span>
        </button>
      </div>

      {!runtimeReady(runtime) || (runtime.modelSource && runtime.modelSource !== "live") ? (
        <p className="catalog-warning">{redactSensitiveText(t(runtime.detail))}</p>
      ) : null}

      <SearchField
        className="runtime-search"
        inputClassName="text-input"
        label={t("按名称或模型 ID 搜索")}
        value={search}
        onChange={setSearch}
        clearOnEscape
      >
        <SearchIcon size={14} aria-hidden="true" />
      </SearchField>

      {runtime.authStatus === "authentication_required" ? (
        <p className="settings-row-meta">{t("登录后可检测可用模型。")}</p>
      ) : models.length ? (
        <ul className="runtime-model-list">
          {models.map((model) => {
            const efforts = model.efforts ?? [];
            return (
              <li className="runtime-model-row" key={model.id}>
                <div className="runtime-model-title">
                  <strong>{model.name}</strong>
                  {model.isDefault ? <span className="runtime-model-default">{t("默认")}</span> : null}
                  {model.custom ? <span className="runtime-model-custom">{t("自定义")}</span> : null}
                  {model.codexFast ? (
                    <ZapIcon
                      size={13}
                      aria-label={t("支持快速模式")}
                      data-tooltip={t("支持快速模式")}
                    />
                  ) : null}
                </div>
                {efforts.length > 0 ? (
                  <span
                    className="runtime-model-meta"
                    data-tooltip={efforts.map(formatEffortLabel).join(" / ")}
                  >
                    {efforts.map(formatEffortLabel).join(" · ")}
                  </span>
                ) : null}
                {model.id.toLowerCase() !== model.name.toLowerCase() ? <code>{model.id}</code> : null}
              </li>
            );
          })}
        </ul>
      ) : (
        <p className="settings-row-meta">{t(search ? "没有匹配的模型" : "暂无可用模型。")}</p>
      )}

      <CustomModelsEditor
        savedModels={savedModels}
        disabled={disabled || detecting}
        onSave={onSaveCustomModels}
        onDirtyChange={onDirtyChange}
      />
    </div>
  );
}
