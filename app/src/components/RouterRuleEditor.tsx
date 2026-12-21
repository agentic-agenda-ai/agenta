import { useState } from "react";
import { sourceKindLabel } from "../lib/format";
import { t } from "../lib/i18n";
import { groupOptionLabel } from "../lib/entityLifecycle";
import type { Group, MatchKind, RouterRule, Workspace } from "../protocol";
import { ChoiceSelect } from "./ChoiceControls";
import { Modal } from "./ui";

const kindLabels: Record<MatchKind, string> = {
  keyword: "关键词",
  workspace: "工作区",
  source: "来源类型",
  regex: "正则表达式",
};

type MatchOption = { value: string; label: string; workspaceIds?: string[] };

function lowerAscii(value: string) {
  return value.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
}

function matchOptions(kind: MatchKind, workspaces: Workspace[], saved?: RouterRule) {
  let options: MatchOption[];
  if (kind === "workspace") {
    options = workspaces.map(({ id, name, path }) => ({
      value: id, label: `${name} · ${path}`, workspaceIds: [id],
    }));
  } else if (kind === "source") {
    options = Object.entries(sourceKindLabel).map(([value, label]) => ({ value, label: t(label) }));
  } else {
    return;
  }

  if (saved?.matchKind === kind && saved.matchValue.trim()) {
    let current = options.find(({ value }) => value === saved.matchValue);
    if (!current) {
      current = { value: saved.matchValue, label: t("{0}（已保存的匹配值）", saved.matchValue) };
      options.unshift(current);
    }
    if (kind === "workspace") {
      // The router checks IDs, paths and names together. A saved value can match several workspaces.
      const value = saved.matchValue.trim();
      const name = lowerAscii(value);
      current.workspaceIds = workspaces
        .filter((workspace) => workspace.id === value || workspace.path === value || lowerAscii(workspace.name) === name)
        .map((workspace) => workspace.id);
    }
  }
  return options;
}

function groupCanMatch(group: Group, choice?: MatchOption) {
  return !choice?.workspaceIds || choice.workspaceIds.some((id) =>
    group.allowedWorkspaceIds.length === 0 || group.allowedWorkspaceIds.includes(id));
}

export function formatRuleMatch(rule: RouterRule, workspaces: Workspace[]) {
  const choice = matchOptions(rule.matchKind, workspaces)?.find(({ value }) => value === rule.matchValue);
  return `${t(kindLabels[rule.matchKind])} · ${choice?.label ?? rule.matchValue}`;
}

export function RouterRuleEditor({ rule, groups, workspaces, saving, onSave, onClose }: {
  rule?: RouterRule;
  groups: Group[];
  workspaces: Workspace[];
  saving: boolean;
  onSave: (rule: RouterRule) => void;
  onClose: () => void;
}) {
  const [draft, setDraft] = useState(() => ({
    id: rule?.id ?? crypto.randomUUID(),
    name: rule?.name ?? "",
    priority: String(rule?.priority ?? 10),
    matchKind: rule?.matchKind ?? "keyword",
    matchValue: rule?.matchValue ?? "",
    groupId: rule?.groupId ?? "",
  }));
  const choices = matchOptions(draft.matchKind, workspaces, rule);
  const choice = choices?.find(({ value }) => value === draft.matchValue);
  const matchValue = choices ? choice?.value ?? "" : draft.matchValue.trim();
  const activeGroups = groups.filter((entry) => !entry.archived);
  const currentGroup = groups.find(({ id }) => id === draft.groupId);
  const group = activeGroups.find(({ id }) => id === draft.groupId);
  const canSave = !saving && Boolean(
    draft.name.trim() && matchValue.trim() && draft.priority !== "" && group && groupCanMatch(group, choice),
  );
  const prompt = { value: "", label: t("请选择…") };
  const groupOptions = [
    ...(draft.groupId && !group
      ? [{
        value: draft.groupId,
        label: currentGroup ? groupOptionLabel(currentGroup) : t("当前小组不可用"),
        disabled: true,
      }]
      : []),
    ...activeGroups.map((entry) => ({
      value: entry.id, label: `${entry.emoji} ${entry.name}`, disabled: !groupCanMatch(entry, choice),
    })),
  ];

  return (
    <Modal
      title={rule ? t("编辑规则「{0}」", rule.name) : t("新建规则")}
      onClose={onClose}
      footer={<>
        <button className="ghost-button" type="button" disabled={saving} onClick={onClose}>{t("取消")}</button>
        <button className="primary-button" type="submit" form="router-rule-form" disabled={!canSave}>
          {saving ? t("保存中…") : t("保存")}
        </button>
      </>}
    >
      <form
        id="router-rule-form"
        style={{ display: "grid", gap: 12 }}
        onSubmit={(event) => {
          event.preventDefault();
          if (canSave) onSave({
            ...draft,
            name: draft.name.trim(),
            priority: Number(draft.priority),
            enabled: rule?.enabled ?? true,
            matchValue,
          });
        }}
      >
        <div className="form-row-2">
          <div>
            <label className="field-label" htmlFor="router-rule-name">{t("名称")}</label>
            <input id="router-rule-name" className="text-input" autoFocus required disabled={saving}
              value={draft.name} onChange={(event) => setDraft({ ...draft, name: event.currentTarget.value })} />
          </div>
          <div style={{ flex: "0 1 7rem" }}>
            <label className="field-label" htmlFor="router-rule-priority">{t("优先级")}</label>
            <input id="router-rule-priority" className="text-input" type="number" required min={-2147483648} max={2147483647} step={1}
              disabled={saving} value={draft.priority} onChange={(event) => setDraft({ ...draft, priority: event.currentTarget.value })} />
          </div>
        </div>
        <div className="form-row-2">
          <div>
            <label className="field-label" htmlFor="router-rule-kind">{t("匹配方式")}</label>
            <ChoiceSelect id="router-rule-kind" value={draft.matchKind} disabled={saving}
              options={(Object.keys(kindLabels) as MatchKind[]).map((value) => ({ value, label: t(kindLabels[value]) }))}
              onChange={(matchKind) => setDraft({ ...draft, matchKind, matchValue: "" })} />
          </div>
          <div>
            <label className="field-label" htmlFor="router-rule-group">{t("目标小组")}</label>
            <ChoiceSelect id="router-rule-group" value={draft.groupId} disabled={saving}
              options={groupOptions.length ? [prompt, ...groupOptions] : []}
              onChange={(groupId) => setDraft({ ...draft, groupId })} />
          </div>
        </div>
        <div>
          <label className="field-label" htmlFor="router-rule-value">{t(kindLabels[draft.matchKind])}</label>
          {choices ? (
            <ChoiceSelect id="router-rule-value" value={matchValue} disabled={saving} emptyLabel={prompt.label}
              options={choices.length ? [
                prompt,
                ...choices.map((option) => ({ ...option, disabled: !!group && !groupCanMatch(group, option) })),
              ] : []}
              onChange={(matchValue) => setDraft({ ...draft, matchValue })} />
          ) : (
            <input id="router-rule-value" className="text-input" required disabled={saving} spellCheck={false}
              value={draft.matchValue} onChange={(event) => setDraft({ ...draft, matchValue: event.currentTarget.value })} />
          )}
        </div>
      </form>
    </Modal>
  );
}
