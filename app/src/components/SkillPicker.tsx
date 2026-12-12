import { t } from "../lib/i18n";
import { useEffect, useState } from "react";
import type { RuntimeKind } from "../protocol";
import { useApp } from "../state";
import { MultiChoicePicker } from "./MultiChoicePicker";

type LocalSkill = { name: string; description: string | null };

export function SkillPicker({
  value,
  onChange,
  labelledBy,
  runtime,
  codexAccountId,
  disabled,
}: {
  value: string[];
  onChange: (value: string[]) => void;
  labelledBy: string;
  runtime?: RuntimeKind;
  codexAccountId?: string | null;
  disabled?: boolean;
}) {
  const { rpc } = useApp();
  const [catalog, setCatalog] = useState<LocalSkill[] | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);

  useEffect(() => {
    let active = true;
    setCatalog(null);
    setLoadFailed(false);
    void rpc<LocalSkill[]>("skills.list", runtime === undefined ? {} : { runtime, codexAccountId: codexAccountId || undefined }).then(
      (skills) => {
        if (active) {
          setCatalog(skills);
          setLoadFailed(false);
        }
      },
      () => {
        if (active) setLoadFailed(true);
      },
    );
    return () => {
      active = false;
    };
  }, [rpc, runtime, codexAccountId]);

  const status = loadFailed
    ? t("无法加载本机技能目录")
    : !catalog
      ? t("正在加载本机技能…")
      : catalog.length === 0
        ? t("暂无本机技能")
        : undefined;

  return (
    <MultiChoicePicker
      variant="columns"
      labelId={labelledBy}
      values={value}
      options={(catalog ?? []).map(({ name, description }) => ({ value: name, label: name, description }))}
      onChange={onChange}
      searchLabel={t("搜索技能名称或说明")}
      unavailableLabel={catalog ? t("本机目录中未找到此技能") : ""}
      status={status}
      disabled={disabled}
    />
  );
}
