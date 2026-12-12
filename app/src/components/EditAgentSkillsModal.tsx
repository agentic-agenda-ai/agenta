import { useId, useState } from "react";
import { t } from "../lib/i18n";
import type { Agent } from "../protocol";
import { useApp } from "../state";
import { ToggleSwitch } from "./ChoiceControls";
import { SkillPicker } from "./SkillPicker";
import { Modal } from "./ui";

export function EditAgentSkillsModal({
  agent,
  onClose,
  onSaved,
}: {
  agent: Agent;
  onClose: () => void;
  onSaved: () => Promise<void>;
}) {
  const { rpc } = useApp();
  const labelId = useId();
  const [skillIsolation, setSkillIsolation] = useState(agent.skillIsolation);
  const [skills, setSkills] = useState(agent.skills);
  const [saving, setSaving] = useState(false);

  async function save() {
    setSaving(true);
    try {
      await rpc("agent.update", { agentId: agent.id, skills, skillIsolation });
      await onSaved();
    } catch {
      // The RPC surfaces the error.
    } finally {
      setSaving(false);
    }
  }

  return (
    <Modal
      title={`${t("编辑技能")} · ${agent.name}`}
      width={skillIsolation ? 720 : undefined}
      onClose={onClose}
      footer={
        <>
          <button className="ghost-button" onClick={onClose}>
            {t("取消")}
          </button>
          <button className="primary-button" disabled={saving} onClick={() => void save()}>
            {saving ? t("保存中…") : t("保存")}
          </button>
        </>
      }
    >
      <label className="skill-row">
        <span className="skill-row-text">
          <span id={labelId}>{t("技能隔离")}</span>
          <span className="skill-note">
            {skillIsolation
              ? t("启用所选技能，并叠加小组和成员授权。")
              : t("跟随运行时默认技能，保留已选项。")}
            {t(" 保存后用于新建或重新加载的会话。")}
          </span>
          <span className="skill-note">{t("工作区和内置技能由运行时管理。")}</span>
        </span>
        <ToggleSwitch aria-labelledby={labelId} checked={skillIsolation} onChange={setSkillIsolation} disabled={saving} />
      </label>
      {skillIsolation ? (
        <SkillPicker
          runtime={agent.runtime}
          codexAccountId={agent.codexAccountId}
          value={skills}
          onChange={setSkills}
          labelledBy={labelId}
          disabled={saving}
        />
      ) : skills.length ? (
        <ul className="multi-choice-chips" aria-label={t("已保留的选择")}>
          {skills.map((skill) => <li className="chip" key={skill}>{skill}</li>)}
        </ul>
      ) : null}
    </Modal>
  );
}
