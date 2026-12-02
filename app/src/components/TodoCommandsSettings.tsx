import { useState } from "react";
import { t } from "../lib/i18n";
import type { InputCommand } from "../protocol";
import { useApp } from "../state";
import { ChoiceSelect } from "./ChoiceControls";
import { Modal } from "./ui";

const commandActions = ["todo", "inbox", "start"] as const;
const commandPresets: Record<InputCommand["action"], { label: string; triggers: string[] }> = {
  todo: { label: "仅记录 Todo", triggers: ["/todo", "/record", "/note"] },
  inbox: { label: "收入收件箱待分拣", triggers: ["/inbox", "/triage", "/collect"] },
  start: { label: "创建并开始", triggers: ["/do", "/start", "/run"] },
};

export function todoCommandActionLabel(action: InputCommand["action"]) {
  return t(commandPresets[action].label);
}

function TodoCommandLabel({ command }: { command: InputCommand }) {
  return (
    <span className="settings-row-info">
      <strong><code>{command.trigger}</code></strong>
      <span className="settings-row-meta">{todoCommandActionLabel(command.action)}</span>
      {command.aliases.length > 0 ? (
        <span className="settings-row-meta">{t("别名")} · {command.aliases.join(" · ")}</span>
      ) : null}
    </span>
  );
}

function TodoCommandEditor({ command, commands, saving, onClose, onSave, onDelete }: {
  command?: InputCommand;
  commands: InputCommand[];
  saving: boolean;
  onClose: () => void;
  onSave: (command: InputCommand) => void;
  onDelete: () => void;
}) {
  const [draft, setDraft] = useState<InputCommand>(() => command ?? {
    id: crypto.randomUUID(),
    trigger: "",
    aliases: [],
    action: "todo",
  });
  const usedNames = new Set(commands.flatMap(({ trigger, aliases }) => [trigger, ...aliases]));

  return (
    <Modal
      title={command ? t("编辑指令「{0}」", command.trigger) : t("新建指令")}
      onClose={onClose}
      footer={(
        <>
          {command ? (
            <button
              className="ghost-button danger"
              type="button"
              style={{ marginInlineEnd: "auto" }}
              disabled={saving}
              onClick={onDelete}
            >
              {t("删除")}
            </button>
          ) : null}
          <button className="ghost-button" type="button" disabled={saving} onClick={onClose}>{t("取消")}</button>
          <button
            className="primary-button"
            type="button"
            disabled={saving || !draft.trigger.trim()}
            onClick={() => onSave({ ...draft, aliases: draft.aliases.filter((alias) => alias.trim()) })}
          >
            {saving ? t("保存中…") : t("保存")}
          </button>
        </>
      )}
    >
      {!command ? (
        <div>
          <div className="field-label" id="todo-command-presets">{t("推荐指令")}</div>
          <div className="bot-actions" role="group" aria-labelledby="todo-command-presets">
            {commandActions.map((action) => {
              const { label, triggers } = commandPresets[action];
              const trigger = triggers.find((name) => !usedNames.has(name));
              return (
                <button
                  className="ghost-button"
                  type="button"
                  key={action}
                  disabled={saving}
                  onClick={() => setDraft({ ...draft, action, trigger: trigger ?? draft.trigger })}
                >
                  {trigger ? `${trigger} · ` : ""}{t(label)}
                </button>
              );
            })}
          </div>
        </div>
      ) : null}
      <div>
        <label className="field-label" htmlFor="todo-command-trigger">{t("指令名")}</label>
        <input
          id="todo-command-trigger"
          className="text-input"
          placeholder={t("以 / 开头")}
          spellCheck={false}
          value={draft.trigger}
          disabled={saving}
          onChange={(event) => setDraft({ ...draft, trigger: event.currentTarget.value })}
        />
      </div>
      <div>
        <label className="field-label" htmlFor="todo-command-action">{t("动作")}</label>
        <ChoiceSelect
          id="todo-command-action"
          value={draft.action}
          options={commandActions.map((action) => ({ value: action, label: t(commandPresets[action].label) }))}
          disabled={saving}
          onChange={(action) => setDraft({ ...draft, action })}
        />
      </div>
      <div>
        <label className="field-label" htmlFor="todo-command-aliases">{t("别名（每行一个）")}</label>
        <textarea
          id="todo-command-aliases"
          className="textarea"
          rows={2}
          spellCheck={false}
          value={draft.aliases.join("\n")}
          disabled={saving}
          onChange={(event) => setDraft({ ...draft, aliases: event.currentTarget.value.split("\n") })}
        />
      </div>
    </Modal>
  );
}

export function TodoCommandsSettings({ commands }: { commands: InputCommand[] }) {
  const { rpc, refresh, toast } = useApp();
  const [editing, setEditing] = useState<InputCommand | "new">();
  const [saving, setSaving] = useState(false);

  async function saveCommands(inputCommands: InputCommand[]) {
    setSaving(true);
    try {
      await rpc("settings.update", { inputCommands });
      setEditing(undefined);
      await refresh();
      toast(t("设置已保存"), "success");
    } catch {
      // The RPC surfaces validation errors and keeps the editor open.
    } finally {
      setSaving(false);
    }
  }

  return (
    <section aria-labelledby="settings-todo-commands-title">
      <div className="settings-section-heading">
        <h2 className="settings-section-title" id="settings-todo-commands-title">{t("Todo 指令")}</h2>
        <button className="primary-button" type="button" disabled={saving} onClick={() => setEditing("new")}>
          {t("新建指令")}
        </button>
      </div>
      <div className="settings-panel">
        {commands.map((command) => (
          <div className="settings-member" key={command.id}>
            <div className="settings-member-copy"><TodoCommandLabel command={command} /></div>
            <button
              className="ghost-button"
              type="button"
              aria-label={t("编辑指令「{0}」", command.trigger)}
              disabled={saving}
              onClick={() => setEditing(command)}
            >
              {t("编辑")}
            </button>
          </div>
        ))}
        {commands.length === 0 ? <p className="settings-empty">{t("还没有 Todo 指令")}</p> : null}
      </div>
      {editing ? (
        <TodoCommandEditor
          command={editing === "new" ? undefined : editing}
          commands={commands}
          saving={saving}
          onClose={() => { if (!saving) setEditing(undefined); }}
          onSave={(command) => void saveCommands(editing === "new"
            ? [...commands, command]
            : commands.map((item) => item.id === command.id ? command : item))}
          onDelete={() => {
            if (editing !== "new" && window.confirm(t("删除指令「{0}」？", editing.trigger))) {
              void saveCommands(commands.filter(({ id }) => id !== editing.id));
            }
          }}
        />
      ) : null}
    </section>
  );
}
