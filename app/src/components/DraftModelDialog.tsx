import { useState } from "react";
import { t } from "../lib/i18n";
import type { ModelInfo } from "../protocol";
import { ChoiceSelect } from "./ChoiceControls";
import { Modal } from "./ui";

export function DraftModelDialog({ current, models, onSelect, onClose }: {
  current: string;
  models: ModelInfo[];
  onSelect: (model: string) => void;
  onClose: () => void;
}) {
  const [selected, setSelected] = useState(current);
  const options = models.map((model) => ({ value: model.id, label: model.name || model.id }));
  if (current && !options.some((option) => option.value === current)) {
    options.unshift({ value: current, label: current });
  }
  return (
    <Modal title={t("选择这段对话的模型")} onClose={onClose} width={420} footer={
      <>
        <button type="button" className="ghost-button" onClick={onClose}>{t("取消")}</button>
        <button type="button" className="primary-button" disabled={!selected} onClick={() => onSelect(selected)}>
          {t("应用到这段对话")}
        </button>
      </>
    }>
      <ChoiceSelect aria-label={t("模型")} options={options} value={selected} onChange={setSelected} />
    </Modal>
  );
}
