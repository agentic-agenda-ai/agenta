import { Combobox } from "@base-ui/react/combobox";
import { CheckIcon, ChevronsUpDownIcon, RefreshCwIcon, SearchIcon } from "lucide-react";
import { useState } from "react";
import { t } from "../lib/i18n";
import { matchesModel } from "../lib/model-favorites";
import { runtimeCapabilities, usesNativeTurnOptions } from "../lib/runtimeCapabilities";
import type { CodexAccountParams, ModelInfo, RuntimeInfo } from "../protocol";
import { useApp } from "../state";
import "./model-controls.css";

export function RefreshCodexButton({ accountId, disabled, withLabel }: {
  accountId?: string | null; disabled?: boolean; withLabel?: boolean;
}) {
  const { rpc, toast, connection } = useApp();
  const [pending, setPending] = useState(false);
  const label = t(pending ? "正在刷新模型…" : "刷新 Codex 模型");
  async function run() {
    if (pending) return;
    setPending(true);
    try {
      const runtime = await rpc<RuntimeInfo>("runtime.refreshCodex", {
        accountId: accountId || null,
      } satisfies CodexAccountParams);
      if (runtime.modelSource === "live") {
        toast(t("已刷新 {0} 个 Codex 模型", runtime.models.length), "success");
      } else {
        toast(runtime.detail, "warning");
      }
    } catch {
      // The RPC client surfaces the failure and keeps the current selection.
    } finally {
      setPending(false);
    }
  }
  return (
    <button type="button" className="catalog-refresh" aria-label={label} aria-busy={pending}
      data-tooltip={withLabel ? undefined : label}
      disabled={pending || disabled || connection !== "online"} onClick={() => void run()}>
      <RefreshCwIcon size={14} aria-hidden="true" />
      {withLabel ? <span>{t(pending ? "正在刷新…" : "刷新模型")}</span> : null}
    </button>
  );
}

export function ModelSelect({ runtime, accountId, labelId, value, onChange, disabled }: {
  runtime?: RuntimeInfo; accountId?: string | null; labelId: string; value: string;
  onChange: (modelId: string) => void; disabled?: boolean;
}) {
  const models = runtime?.models ?? [];
  const selected = models.find((model) => model.id === value);
  const isCodex = usesNativeTurnOptions(runtimeCapabilities(runtime?.kind, runtime ? [runtime] : undefined));
  return (
    <div className="catalog-choice">
      <div className="catalog-choice-line">
        {models.length ? (
          <Combobox.Root<ModelInfo> items={models} value={selected ?? null}
            filter={(model, search) => matchesModel(search, model.id, model.name, runtime?.name)}
            itemToStringLabel={(model) => model.name} itemToStringValue={(model) => model.id}
            isItemEqualToValue={(a, b) => a.id === b.id}
            onValueChange={(model) => { if (model) onChange(model.id); }}
            autoHighlight disabled={disabled}>
            <Combobox.Trigger className="catalog-trigger" aria-labelledby={labelId} data-tooltip={value}>
              <span>{selected?.name ?? (value || t("选择模型"))}</span>
              <ChevronsUpDownIcon size={14} aria-hidden="true" />
            </Combobox.Trigger>
            <Combobox.Portal>
              <Combobox.Positioner align="start" sideOffset={5} className="catalog-positioner">
                <Combobox.Popup className="catalog-popup">
                  <div className="catalog-search">
                    <SearchIcon size={15} aria-hidden="true" />
                    <Combobox.Input aria-label={t("搜索模型…")} placeholder={t("按名称或模型 ID 搜索")} />
                  </div>
                  <Combobox.Empty className="catalog-empty">{t("没有匹配的模型")}</Combobox.Empty>
                  <Combobox.List className="catalog-options">
                    {(model: ModelInfo) => (
                      <Combobox.Item key={model.id} value={model} className="catalog-option">
                        <span>{model.name}{model.name.toLowerCase() !== model.id.toLowerCase() ? <small>{model.id}</small> : null}</span>
                        {model.isDefault ? <small>{t("默认")}</small> : null}
                        <Combobox.ItemIndicator><CheckIcon size={14} aria-hidden="true" /></Combobox.ItemIndicator>
                      </Combobox.Item>
                    )}
                  </Combobox.List>
                </Combobox.Popup>
              </Combobox.Positioner>
            </Combobox.Portal>
          </Combobox.Root>
        ) : (
          <input aria-labelledby={labelId} className="text-input" value={value} disabled={disabled}
            onChange={(event) => onChange(event.target.value)} placeholder={t("模型 ID")} />
        )}
        {isCodex ? <RefreshCodexButton accountId={accountId} disabled={disabled} /> : null}
      </div>
      {isCodex && runtime?.modelSource && runtime.modelSource !== "live"
        ? <small className="catalog-warning">{t(runtime.modelSource === "cache" ? "正在使用本地缓存" : "未读取到模型，请刷新或输入模型 ID")}</small>
        : value && models.length > 0 && !selected
          ? <small className="catalog-warning">{t("当前模型未在目录中列出")}</small> : null}
    </div>
  );
}
