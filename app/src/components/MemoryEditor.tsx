import { ArrowUpRight, ChevronRight } from "lucide-react";
import { useState } from "react";
import type { Agent, Memory, MemoryScope, Session } from "../protocol";
import { copyTextWithFeedback } from "../lib/clipboard";
import { dateTime } from "../lib/format";
import { t } from "../lib/i18n";
import { Markdown } from "./Markdown";
import { MemoryRichEditor } from "./MemoryRichEditor";
import "./MemoryWorkspace.css";

export const MEMORY_MAX_CHARS = 2000;

export type MemoryScopeOption = {
  key: string;
  scope: MemoryScope;
  scopeId: string;
  label: string;
  shortLabel?: string;
};

export function memoryScopeKey(scope: MemoryScope, scopeId: string): string {
  return scope === "global" ? "global:global" : `${scope}:${scopeId}`;
}

export function memoryCharLength(text: string): number {
  return Array.from(text.trim()).length;
}

export function memoryHeadline(content: string): string {
  const first = content
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean);
  if (!first) return t("未命名记忆");
  const stripped = first
    .replace(/^(?:#{1,6}\s+|>[ \t]*|[-+*][ \t]+|\d+[.)][ \t]+)/, "")
    .replace(/[`*_~]/g, "")
    .trim();
  const clean = stripped || first;
  const chars = Array.from(clean);
  return chars.length > 26 ? `${chars.slice(0, 26).join("")}…` : clean;
}

export function memoryPreview(content: string, maxChars = 76): string {
  const lines = content
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length <= 1) return "";
  const rest = lines
    .slice(1)
    .map((line) =>
      line
        .replace(/^(?:#{1,6}\s+|>[ \t]*|[-+*][ \t]+|\d+[.)][ \t]+)/, "")
        .replace(/[`*_~]/g, "")
        .trim(),
    )
    .filter(Boolean)
    .join(" · ")
    .replace(/\s+/g, " ")
    .trim();
  if (!rest) return "";
  const chars = Array.from(rest);
  return chars.length > maxChars ? `${chars.slice(0, maxChars).join("")}…` : rest;
}

export function MemoryComposer({
  value,
  placeholder,
  scopeOptions,
  selectedKey,
  onSelectScope,
  onChange,
  onSubmit,
  onCancel,
  autoFocus = false,
  disabled,
  offline,
  busy,
  ready = true,
  lengthErrorId = "todo-memory-length",
}: {
  value: string;
  placeholder: string;
  scopeOptions: MemoryScopeOption[];
  selectedKey: string;
  onSelectScope: (key: string) => void;
  onChange: (next: string) => void;
  onSubmit: () => void | Promise<void>;
  onCancel?: () => void;
  autoFocus?: boolean;
  disabled?: boolean;
  offline: boolean;
  busy: boolean;
  ready?: boolean;
  lengthErrorId?: string;
}) {
  const trimmed = value.trim();
  const charCount = memoryCharLength(value);
  const tooLong = charCount > MEMORY_MAX_CHARS;
  const canSubmit = Boolean(!disabled && !busy && ready && !offline && trimmed && !tooLong);

  return (
    <>
      <form
        className="memory-composer"
        onSubmit={(event) => {
          event.preventDefault();
          if (canSubmit) void onSubmit();
        }}
      >
        <div className="memory-composer-top">
          <div className="memory-scope-tabs" role="group" aria-label={t("写入层级")}>
            <span className="settings-row-meta">{t("保存到")}</span>
            {scopeOptions.map((option) => (
              <button
                key={option.key}
                type="button"
                className={`choice-pill${selectedKey === option.key ? " active" : ""}`}
                aria-pressed={selectedKey === option.key}
                onClick={() => onSelectScope(option.key)}
              >
                {option.label}
              </button>
            ))}
          </div>
          {onCancel ? (
            <button type="button" className="memory-action-button" onClick={onCancel}>
              {t("收起")}
            </button>
          ) : null}
        </div>

        <div className="memory-composer-body">
          <MemoryRichEditor
            value={value}
            placeholder={placeholder}
            ariaLabel={t("记一条结论")}
            disabled={disabled || busy}
            invalid={tooLong}
            describedBy={tooLong ? lengthErrorId : undefined}
            minHeight={112}
            autoFocus={autoFocus}
            onChange={onChange}
            onSave={() => {
              if (canSubmit) void onSubmit();
            }}
            onEscape={onCancel}
          />
        </div>

        <div className="memory-composer-footer">
          <div className="memory-composer-hints">
            <span className="memory-char-count" data-over={tooLong || undefined}>
              {charCount} / {MEMORY_MAX_CHARS}
            </span>
            <span>{t("所见即所得 · ⌘S 保存")}</span>
          </div>
          <div className="memory-edit-buttons">
            {onCancel ? (
              <button type="button" className="ghost-button" onClick={onCancel}>
                {t("取消")}
              </button>
            ) : null}
            <button
              type="submit"
              className="primary-button"
              disabled={!canSubmit}
              data-tooltip={offline ? t("连接恢复后可用") : undefined}
            >
              {t(busy ? "处理中…" : "记下")}
            </button>
          </div>
        </div>
      </form>
      {tooLong ? (
        <p id={lengthErrorId} className="todo-inline-error" role="alert">
          {t("记忆最多可保存 {0} 个字符。", MEMORY_MAX_CHARS)}
        </p>
      ) : null}
    </>
  );
}

export function MemoryCard({
  memory,
  anchor,
  sourceSession,
  sourceAgent,
  sourceAgentName,
  scopeBadge,
  inactiveBadge,
  scopeOptions,
  collapsible = false,
  expanded = true,
  onToggleExpand,
  canEdit,
  canDelete,
  busy,
  offline,
  toast,
  onOpenSession,
  onUpdate,
  onDelete,
}: {
  memory: Memory;
  anchor?: string;
  sourceSession?: Session;
  sourceAgent?: Agent;
  sourceAgentName?: string;
  scopeBadge?: string;
  inactiveBadge?: string;
  scopeOptions?: MemoryScopeOption[];
  collapsible?: boolean;
  expanded?: boolean;
  onToggleExpand?: () => void;
  canEdit: boolean;
  canDelete: boolean;
  busy: boolean;
  offline: boolean;
  toast: (message: string, tone?: "success" | "info" | "error") => void;
  onOpenSession?: (session: Session, anchor: string) => void;
  onUpdate: (memory: Memory, nextContent: string, nextTarget?: { scope: MemoryScope; scopeId: string }) => Promise<void>;
  onDelete: (memory: Memory) => Promise<void>;
}) {
  const [editing, setEditing] = useState(false);
  const [editText, setEditText] = useState(memory.content);
  const currentKey = memoryScopeKey(memory.scope, memory.scopeId);
  const [selectedScopeKey, setSelectedScopeKey] = useState(currentKey);
  const [saving, setSaving] = useState(false);

  const editTrimmed = editText.trim();
  const editCharCount = memoryCharLength(editText);
  const editTooLong = editCharCount > MEMORY_MAX_CHARS;
  const targetOption = scopeOptions?.find((option) => option.key === selectedScopeKey);
  const scopeChanged = Boolean(targetOption && targetOption.key !== currentKey);
  const contentChanged = editTrimmed !== memory.content.trim() || editText !== memory.content;
  const canSave = Boolean(
    editing && !saving && !busy && !offline && editTrimmed && !editTooLong && (contentChanged || scopeChanged),
  );

  function startEdit() {
    setEditText(memory.content);
    setSelectedScopeKey(currentKey);
    setEditing(true);
  }

  async function saveEdit() {
    if (!canSave) return;
    setSaving(true);
    try {
      await onUpdate(
        memory,
        editText,
        scopeChanged && targetOption ? { scope: targetOption.scope, scopeId: targetOption.scopeId } : undefined,
      );
      setEditing(false);
    } finally {
      setSaving(false);
    }
  }

  if (collapsible && !expanded && !editing) {
    const headline = memoryHeadline(memory.content);
    const preview = memoryPreview(memory.content, 68);
    return (
      <div id={anchor} tabIndex={-1} className="memory-row memory-card is-compact">
        <button
          type="button"
          className="memory-compact-row"
          aria-expanded={false}
          onClick={onToggleExpand}
        >
          <ChevronRight size={14} className="memory-compact-chevron" aria-hidden="true" />
          <span className="memory-compact-main">
            <span className="memory-compact-headline-row">
              <strong className="memory-compact-headline">{headline}</strong>
              {scopeBadge ? <span className="chip dim memory-compact-chip">{scopeBadge}</span> : null}
              {inactiveBadge ? <span className="memory-compact-inactive">{inactiveBadge}</span> : null}
            </span>
            {preview ? <span className="memory-compact-preview">{preview}</span> : null}
          </span>
          <span className="memory-compact-time">{dateTime(memory.updatedAt)}</span>
        </button>
      </div>
    );
  }

  return (
    <div id={anchor} tabIndex={-1} className="memory-row memory-card">
      {editing ? (
        <div className="memory-edit-form">
          {scopeOptions?.length ? (
            <div className="memory-edit-head">
              <label className="memory-edit-scope">
                <span>{t("所属作用域")}</span>
                <select
                  aria-label={t("所属作用域")}
                  value={selectedScopeKey}
                  disabled={saving || busy}
                  onChange={(event) => setSelectedScopeKey(event.currentTarget.value)}
                >
                  {scopeOptions.map((option) => (
                    <option key={option.key} value={option.key}>
                      {option.shortLabel ?? option.label}
                    </option>
                  ))}
                </select>
              </label>
            </div>
          ) : null}

          <MemoryRichEditor
            value={editText}
            ariaLabel={t("编辑记忆内容")}
            disabled={saving || busy}
            invalid={editTooLong}
            minHeight={132}
            autoFocus
            onChange={setEditText}
            onSave={() => {
              if (canSave) void saveEdit();
            }}
            onEscape={() => setEditing(false)}
          />

          {editTooLong ? (
            <p className="todo-inline-error" role="alert">
              {t("记忆最多可保存 {0} 个字符。", MEMORY_MAX_CHARS)}
            </p>
          ) : null}

          <div className="memory-edit-footer">
            <span className="memory-char-count settings-row-meta" data-over={editTooLong || undefined}>
              {editCharCount} / {MEMORY_MAX_CHARS}
            </span>
            <div className="memory-edit-buttons">
              <button
                type="button"
                className="ghost-button"
                disabled={saving}
                onClick={() => setEditing(false)}
              >
                {t("取消")}
              </button>
              <button
                type="button"
                className="primary-button"
                disabled={!canSave}
                onClick={() => void saveEdit()}
              >
                {t(saving ? "处理中…" : "保存")}
              </button>
            </div>
          </div>
        </div>
      ) : (
        <>
          <div className="memory-copy">
            <div className="memory-markdown">
              <Markdown text={memory.content} />
            </div>
          </div>
          <div className="memory-card-footer">
            <div className="todo-memory-source">
              {scopeBadge ? <span className="chip dim">{scopeBadge}</span> : null}
              {inactiveBadge ? <span className="memory-compact-inactive">{inactiveBadge}</span> : null}
              {memory.sourceSessionId ? (
                <span className="memory-origin-badge agent">
                  {sourceAgentName || sourceAgent ? t("Agent 记录 · {0}", sourceAgentName ?? sourceAgent!.name) : t("Agent 记录")}
                </span>
              ) : (
                <span className="memory-origin-badge manual">{t("手动记录")}</span>
              )}
              <span className="settings-row-meta">{dateTime(memory.updatedAt)}</span>
              {sourceSession && anchor && onOpenSession ? (
                <button
                  type="button"
                  className="memory-source-link"
                  onClick={() => onOpenSession(sourceSession, anchor)}
                >
                  <span>{t("查看来源会话")}</span>
                  <ArrowUpRight size={13} aria-hidden="true" />
                </button>
              ) : memory.sourceSessionId ? (
                <span className="settings-row-meta">{t("来源会话不可用")}</span>
              ) : null}
            </div>

            <div className="memory-card-actions">
              {collapsible && onToggleExpand ? (
                <button
                  type="button"
                  className="memory-action-button"
                  onClick={onToggleExpand}
                >
                  {t("收起")}
                </button>
              ) : null}
              <button
                type="button"
                className="memory-action-button"
                onClick={() => void copyTextWithFeedback(memory.content, toast)}
              >
                {t("复制")}
              </button>
              {canEdit ? (
                <button
                  type="button"
                  className="memory-action-button"
                  disabled={busy || offline}
                  data-tooltip={offline ? t("连接恢复后可用") : undefined}
                  onClick={startEdit}
                >
                  {t("编辑")}
                </button>
              ) : null}
              {canDelete ? (
                <button
                  type="button"
                  className="memory-action-button danger"
                  disabled={busy || offline}
                  data-tooltip={offline ? t("连接恢复后可用") : undefined}
                  onClick={() => void onDelete(memory)}
                >
                  {t("删除")}
                </button>
              ) : null}
            </div>
          </div>
        </>
      )}
    </div>
  );
}
