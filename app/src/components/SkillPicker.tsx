import { t } from "../lib/i18n";
import { useEffect, useState } from "react";
import type { RuntimeKind } from "../protocol";
import { useApp } from "../state";
import { ToggleSwitch } from "./ChoiceControls";

type LocalSkill = { name: string; description: string | null };

export function SkillPicker({
  value,
  onChange,
  labelledBy,
  runtime,
}: {
  value: string[];
  onChange: (value: string[]) => void;
  labelledBy: string;
  runtime?: RuntimeKind;
}) {
  const { rpc } = useApp();
  const [query, setQuery] = useState("");
  const [catalog, setCatalog] = useState<LocalSkill[] | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);

  useEffect(() => {
    let active = true;
    void rpc<LocalSkill[]>("skills.list", runtime === undefined ? {} : { runtime }).then(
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
  }, [rpc, runtime]);

  const skillsByName = new Map((catalog ?? []).map((skill) => [skill.name, skill]));
  const selected = new Set(value);
  for (const name of selected) {
    if (!skillsByName.has(name)) {
      skillsByName.set(name, { name, description: catalog ? t("本机目录中未找到此技能") : null });
    }
  }
  const search = query.trim().toLowerCase();
  const matching = [...skillsByName.values()].filter(({ name, description }) =>
    name.toLowerCase().includes(search) || description?.toLowerCase().includes(search),
  );
  const status = loadFailed
    ? t("无法加载本机技能目录")
    : !catalog
      ? t("正在加载本机技能…")
      : skillsByName.size === 0
        ? t("暂无本机技能")
        : matching.length === 0
          ? t("没有匹配的技能")
          : null;

  return (
    <div className="skill-picker" role="group" aria-labelledby={labelledBy}>
      <input
        type="search"
        className="text-input"
        aria-label={t("搜索本机技能")}
        placeholder={t("搜索技能名称或说明")}
        value={query}
        onChange={(event) => setQuery(event.currentTarget.value)}
      />
      {status ? <div className="skill-note" role="status">{status}</div> : null}
      {matching.length > 0 ? (
        <div className="skill-picker-list">
          {matching.map(({ name, description }) => (
            <label className="skill-row" key={name}>
              <span className="skill-row-text">
                <span>{name}</span>
                {description ? <span className="skill-note">{description}</span> : null}
              </span>
              <ToggleSwitch
                aria-label={name}
                checked={selected.has(name)}
                onChange={(checked) => onChange(checked ? [...value, name] : value.filter((skill) => skill !== name))}
              />
            </label>
          ))}
        </div>
      ) : null}
    </div>
  );
}
