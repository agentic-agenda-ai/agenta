import { ArrowUpRight } from "lucide-react";
import { useLayoutEffect, useRef, useState, type KeyboardEvent, type RefObject } from "react";
import type { Agent, Memory, MemoryScope, Session } from "../protocol";
import { copyTextWithFeedback } from "../lib/clipboard";
import { dateTime } from "../lib/format";
import { t } from "../lib/i18n";
import { Markdown } from "./Markdown";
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

function useAutoGrowTextarea(
  ref: RefObject<HTMLTextAreaElement | null>,
  value: string,
  active: boolean,
  manualHeightRef: RefObject<number>,
) {
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || !active) return;
    if (!value) manualHeightRef.current = 0;
    el.style.height = "auto";
    const desired = Math.max(96, Math.min(340, el.scrollHeight), manualHeightRef.current);
    el.style.height = `${desired}px`;
  }, [active, manualHeightRef, ref, value]);
}

function submitOnModEnter(event: KeyboardEvent<HTMLTextAreaElement>, canSubmit: boolean, submit: () => void) {
  if ((event.metaKey || event.ctrlKey) && event.key === "Enter" && !event.nativeEvent.isComposing) {
    event.preventDefault();
    if (canSubmit) submit();
  }
}

export function MemoryComposer({
  value,
  placeholder,
  scopeOptions,
  selectedKey,
  onSelectScope,
  onChange,
  onSubmit,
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
  disabled?: boolean;
  offline: boolean;
  busy: boolean;
  ready?: boolean;
  lengthErrorId?: string;
}) {
  const [mode, setMode] = useState<"edit" | "preview">("edit");
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const manualHeight = useRef(0);
  const trimmed = value.trim();
  const charCount = memoryCharLength(value);
  const tooLong = charCount > MEMORY_MAX_CHARS;
  const canSubmit = Boolean(!disabled && !busy && ready && !offline && trimmed && !tooLong);

  useAutoGrowTextarea(textareaRef, value, mode === "edit", manualHeight);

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
          <div className="memory-mode-switch" role="tablist" aria-label={t("编辑模式")}>
            <button
              type="button"
              role="tab"
              className="memory-mode-tab"
              aria-selected={mode === "edit"}
              onClick={() => setMode("edit")}
            >
              {t("撰写")}
            </button>
            <button
              type="button"
              role="tab"
              className="memory-mode-tab"
              aria-selected={mode === "preview"}
              onClick={() => setMode("preview")}
            >
              {t("预览")}
            </button>
          </div>
        </div>

        <div className="memory-composer-body">
          {mode === "preview" ? (
            <div className="memory-composer-preview">
              {trimmed ? (
                <div className="memory-markdown">
                  <Markdown text={value} />
                </div>
              ) : (
                <span className="settings-row-meta">{t("输入内容后可在这里预览 Markdown 效果。")}</span>
              )}
            </div>
          ) : (
            <textarea
              ref={textareaRef}
              aria-label={t("记一条结论")}
              value={value}
              rows={3}
              aria-invalid={tooLong}
              aria-describedby={tooLong ? lengthErrorId : undefined}
              placeholder={placeholder}
              onPointerUp={(event) => {
                manualHeight.current = event.currentTarget.getBoundingClientRect().height;
              }}
              onKeyDown={(event) => submitOnModEnter(event, canSubmit, () => void onSubmit())}
              onChange={(event) => onChange(event.target.value)}
            />
          )}
        </div>

        <div className="memory-composer-footer">
          <div className="memory-composer-hints">
            <span className="memory-char-count" data-over={tooLong || undefined}>
              {charCount} / {MEMORY_MAX_CHARS}
            </span>
            <span>{t("支持 Markdown · ⌘↵ 保存")}</span>
          </div>
          <button
            type="submit"
            className="primary-button"
            disabled={!canSubmit}
            title={offline ? t("连接恢复后可用") : undefined}
          >
            {t(busy ? "处理中…" : "记下")}
          </button>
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
  scopeBadge,
  scopeOptions,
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
  scopeBadge?: string;
  scopeOptions?: MemoryScopeOption[];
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
  const [editMode, setEditMode] = useState<"edit" | "preview">("edit");
  const currentKey = memoryScopeKey(memory.scope, memory.scopeId);
  const [selectedScopeKey, setSelectedScopeKey] = useState(currentKey);
  const [saving, setSaving] = useState(false);
  const editTextareaRef = useRef<HTMLTextAreaElement>(null);
  const manualHeight = useRef(0);

  useAutoGrowTextarea(editTextareaRef, editText, editing && editMode === "edit", manualHeight);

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
    setEditMode("edit");
    manualHeight.current = 0;
    setEditing(true);
    requestAnimationFrame(() => editTextareaRef.current?.focus());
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

  return (
    <div id={anchor} tabIndex={-1} className="memory-row memory-card">
      {editing ? (
        <div className="memory-edit-form">
          <div className="memory-edit-head">
            {scopeOptions?.length ? (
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
            ) : (
              <span />
            )}
            <div className="memory-mode-switch" role="tablist" aria-label={t("编辑模式")}>
              <button
                type="button"
                role="tab"
                className="memory-mode-tab"
                aria-selected={editMode === "edit"}
                onClick={() => setEditMode("edit")}
              >
                {t("撰写")}
              </button>
              <button
                type="button"
                role="tab"
                className="memory-mode-tab"
                aria-selected={editMode === "preview"}
                onClick={() => setEditMode("preview")}
              >
                {t("预览")}
              </button>
            </div>
          </div>

          {editMode === "preview" ? (
            <div className="memory-edit-preview">
              <div className="memory-markdown">
                <Markdown text={editText} />
              </div>
            </div>
          ) : (
            <textarea
              ref={editTextareaRef}
              className="memory-edit-textarea"
              aria-label={t("编辑记忆内容")}
              value={editText}
              disabled={saving || busy}
              onPointerUp={(event) => {
                manualHeight.current = event.currentTarget.getBoundingClientRect().height;
              }}
              onKeyDown={(event) => {
                if (event.key === "Escape") {
                  event.preventDefault();
                  setEditing(false);
                  return;
                }
                submitOnModEnter(event, canSave, () => void saveEdit());
              }}
              onChange={(event) => setEditText(event.target.value)}
            />
          )}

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
              {memory.sourceSessionId ? (
                <span className="memory-origin-badge agent">
                  {sourceAgent ? t("Agent 记录 · {0}", sourceAgent.name) : t("Agent 记录")}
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
                  title={offline ? t("连接恢复后可用") : undefined}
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
                  title={offline ? t("连接恢复后可用") : undefined}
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
