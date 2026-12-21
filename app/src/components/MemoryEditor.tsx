import { ArrowUpRight, ChevronDown, ChevronRight, Copy, Pencil, Trash2, TriangleAlertIcon } from "lucide-react";
import { useState } from "react";
import type { Agent, Memory, MemoryMode, MemoryScope, Session } from "../protocol";
import { copyTextWithFeedback } from "../lib/clipboard";
import { dateTime } from "../lib/format";
import { t } from "../lib/i18n";
import {
  MEMORY_ALWAYS_SESSION_BUDGET,
  MEMORY_ALWAYS_SOFT_LIMIT,
  MEMORY_INDEX_MAX_CHARS,
  MEMORY_INDEX_MAX_LINES,
  memoryAlwaysCharCount,
  memoryModeLabel,
  memoryTitleOf,
  normalizeMemoryMode,
  type MemoryBudgetSummary,
} from "../lib/memoryContext";
import { MemoryFileActions } from "./MemoryFiles";
import { MemoryMarkdown } from "./MemoryMarkdown";
import { MemoryRichEditor } from "./MemoryRichEditor";
import "./MemoryWorkspace.css";

export type MemoryScopeOption = {
  key: string;
  scope: MemoryScope;
  scopeId: string;
  label: string;
  shortLabel?: string;
};

export type MemoryUpdateInput = {
  title: string;
  mode: MemoryMode;
  content: string;
  target?: { scope: MemoryScope; scopeId: string };
};

export function memoryScopeKey(scope: MemoryScope, scopeId: string): string {
  return scope === "global" ? "global:global" : `${scope}:${scopeId}`;
}

export function memoryCharLength(text: string): number {
  return Array.from(text.trim()).length;
}

// Strip paired formatting only. A filename, glob or home directory may contain Markdown punctuation.
function previewLine(line: string) {
  return line.trim()
    .replace(/^(?:#{1,6}\s+|>[ \t]*|[-+*][ \t]+|\d+[.)][ \t]+)/, "")
    .replace(/(^|\s)(\*\*|__|~~|`|\*|_)(\S(?:.*?\S)?)\2(?=\s|$|[，。,:：])/gu, "$1$3")
    .trim();
}

export function memoryHeadline(content: string): string {
  const first = content.trim().split(/\r?\n/, 1)[0];
  if (!first) return t("未命名记忆");
  const clean = previewLine(first) || first;
  const chars = Array.from(clean);
  return chars.length > 26 ? `${chars.slice(0, 26).join("")}…` : clean;
}

export function memoryPreview(content: string, maxChars = 76): string {
  const rest = content.trim().split(/\r?\n/).slice(1).map(previewLine)
    .filter(Boolean).join(" · ").replace(/\s+/g, " ");
  const chars = Array.from(rest);
  return chars.length > maxChars ? `${chars.slice(0, maxChars).join("")}…` : rest;
}

export function MemoryRuleSwitch({
  mode,
  onChange,
  disabled,
  ariaLabel,
}: {
  mode: MemoryMode;
  onChange: (next: MemoryMode) => void;
  disabled?: boolean;
  ariaLabel?: string;
}) {
  return (
    <div className="memory-rule-switch" role="tablist" aria-label={ariaLabel ?? t("记忆类型")}>
      {(["always", "on_demand"] as const).map((value) => (
        <button
          key={value}
          type="button"
          role="tab"
          className="memory-rule-tab"
          data-memory-rule-tab={value}
          aria-selected={mode === value}
          disabled={disabled}
          onClick={() => onChange(value)}
        >
          {t(memoryModeLabel(value))}
        </button>
      ))}
    </div>
  );
}

export function MemoryRuleHelp({ mode }: { mode: MemoryMode }) {
  return (
    <p className="memory-rule-help">
      {t(mode === "always"
        ? "常驻规则（始终遵守）：全文直接注入首轮与增量同步；单条建议不超过 {0} 字符，单会话总预算 {1} 字符。"
        : "参考资料（按需查阅）：首轮只注入目录索引，正文由 Agent 按需读取磁盘最新内容。",
        String(MEMORY_ALWAYS_SOFT_LIMIT), String(MEMORY_ALWAYS_SESSION_BUDGET))}
    </p>
  );
}

export function MemoryRuleLengthWarning({
  content,
  mode,
  id,
}: {
  content: string;
  mode: MemoryMode;
  id?: string;
}) {
  if (mode !== "always") return null;
  const chars = memoryAlwaysCharCount(content);
  if (chars <= MEMORY_ALWAYS_SOFT_LIMIT) return null;
  return (
    <p id={id} className="memory-rule-warning" role="status" data-memory-rule-warning="true">
      <TriangleAlertIcon size={13} aria-hidden="true" />
      <span>
        {t("常驻规则建议不超过 {0} 字符，当前 {1} 字符；超出会占用单会话 {2} 字符预算。",
          String(MEMORY_ALWAYS_SOFT_LIMIT), String(chars), String(MEMORY_ALWAYS_SESSION_BUDGET))}
      </span>
    </p>
  );
}

export function MemoryBudgetNotice({
  budget,
  className,
  showOverSoftLimit = true,
}: {
  budget: MemoryBudgetSummary;
  className?: string;
  showOverSoftLimit?: boolean;
}) {
  const overSoft = showOverSoftLimit ? budget.overSoftLimit : [];
  if (!budget.alwaysOverBudget && !budget.indexOverBudget && overSoft.length === 0) return null;
  return (
    <div
      className={`memory-budget-notice${className ? ` ${className}` : ""}`}
      role="status"
      data-memory-budget-warning="true"
    >
      <TriangleAlertIcon size={14} aria-hidden="true" />
      <div className="memory-budget-copy">
        {budget.alwaysOverBudget ? (
          <p>
            {t("常驻规则共 {0} 字符，超出单会话 {1} 字符预算；注入时按 Todo > 项目 > 全局、更新时间由新到旧保留，未注入 {2} 条。",
              String(budget.alwaysChars), String(MEMORY_ALWAYS_SESSION_BUDGET),
              String(budget.alwaysOmittedIds.length))}
          </p>
        ) : null}
        {budget.indexOverBudget ? (
          <p>
            {t("参考资料索引共 {0} 行 / {1} 字符，超出 {2} 行 / {3} 字符预算；未索引 {4} 条。",
              String(budget.indexLines), String(budget.indexChars),
              String(MEMORY_INDEX_MAX_LINES), String(MEMORY_INDEX_MAX_CHARS),
              String(budget.indexOmittedIds.length))}
          </p>
        ) : null}
        {overSoft.length > 0 ? (
          <p>
            {t("有 {0} 条常驻规则超过建议的 {1} 字符，建议精简或改为参考资料。",
              String(overSoft.length), String(MEMORY_ALWAYS_SOFT_LIMIT))}
          </p>
        ) : null}
      </div>
    </div>
  );
}

function MemoryModePill({ mode }: { mode: MemoryMode }) {
  return (
    <span className="memory-mode-pill" data-mode={mode}>
      {t(memoryModeLabel(mode))}
    </span>
  );
}

export function MemoryComposer({
  value,
  title,
  mode,
  placeholder,
  scopeOptions,
  selectedKey,
  onSelectScope,
  onChange,
  onTitleChange,
  onModeChange,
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
  title: string;
  mode: MemoryMode;
  placeholder: string;
  scopeOptions: MemoryScopeOption[];
  selectedKey: string;
  onSelectScope: (key: string) => void;
  onChange: (next: string) => void;
  onTitleChange: (next: string) => void;
  onModeChange: (next: MemoryMode) => void;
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
  const canSubmit = Boolean(!disabled && !busy && ready && !offline && trimmed);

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

        <div className="memory-composer-meta">
          <input
            type="text"
            className="memory-title-input"
            aria-label={t("记忆标题")}
            placeholder={t("标题（留空则使用正文首行）")}
            value={title}
            disabled={disabled || busy}
            onChange={(event) => onTitleChange(event.currentTarget.value)}
          />
          <MemoryRuleSwitch
            mode={mode}
            onChange={onModeChange}
            disabled={disabled || busy}
          />
        </div>
        <MemoryRuleHelp mode={mode} />

        <div className="memory-composer-body">
          <MemoryRichEditor
            value={value}
            placeholder={placeholder}
            ariaLabel={t("记一条结论")}
            disabled={disabled || busy}
            invalid={false}
            describedBy={mode === "always" && charCount > MEMORY_ALWAYS_SOFT_LIMIT ? lengthErrorId : undefined}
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
            <span className="memory-char-count" data-over={mode === "always" && charCount > MEMORY_ALWAYS_SOFT_LIMIT || undefined}>
              {t("{0} 字符", String(charCount))}
              {mode === "always" ? ` · ${t("建议 ≤ {0}", String(MEMORY_ALWAYS_SOFT_LIMIT))}` : ""}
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
      <MemoryRuleLengthWarning content={value} mode={mode} id={lengthErrorId} />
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
  omitted = false,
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
  omitted?: boolean;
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
  onUpdate: (memory: Memory, next: MemoryUpdateInput) => Promise<void>;
  onDelete: (memory: Memory) => Promise<void>;
}) {
  const [editing, setEditing] = useState(false);
  const [editText, setEditText] = useState(memory.content);
  const [editTitle, setEditTitle] = useState(memoryTitleOf(memory));
  const [editMode, setEditMode] = useState<MemoryMode>(normalizeMemoryMode(memory.mode));
  const currentKey = memoryScopeKey(memory.scope, memory.scopeId);
  const [selectedScopeKey, setSelectedScopeKey] = useState(currentKey);
  const [saving, setSaving] = useState(false);

  const currentTitle = memoryTitleOf(memory);
  const currentMode = normalizeMemoryMode(memory.mode);
  const editTrimmed = editText.trim();
  const editCharCount = memoryCharLength(editText);
  const targetOption = scopeOptions?.find((option) => option.key === selectedScopeKey);
  const scopeChanged = Boolean(targetOption && targetOption.key !== currentKey);
  const contentChanged = editTrimmed !== memory.content.trim() || editText !== memory.content;
  const titleChanged = editTitle.trim() !== currentTitle;
  const modeChanged = editMode !== currentMode;
  const canSave = Boolean(
    editing && !saving && !busy && !offline && editTrimmed
    && (contentChanged || titleChanged || modeChanged || scopeChanged),
  );

  function startEdit() {
    setEditText(memory.content);
    setEditTitle(memoryTitleOf(memory));
    setEditMode(normalizeMemoryMode(memory.mode));
    setSelectedScopeKey(currentKey);
    setEditing(true);
  }

  async function saveEdit() {
    if (!canSave) return;
    setSaving(true);
    try {
      await onUpdate(memory, {
        title: editTitle.trim() || memoryHeadline(editText),
        mode: editMode,
        content: editText,
        ...(scopeChanged && targetOption
          ? { target: { scope: targetOption.scope, scopeId: targetOption.scopeId } }
          : {}),
      });
      setEditing(false);
    } finally {
      setSaving(false);
    }
  }

  const omittedBadge = omitted ? (
    <span className="memory-compact-inactive memory-omitted-badge">{t("未注入")}</span>
  ) : null;

  if (collapsible && !expanded && !editing) {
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
              <strong className="memory-compact-headline">{currentTitle}</strong>
              <MemoryModePill mode={currentMode} />
              {scopeBadge ? <span className="chip dim memory-compact-chip">{scopeBadge}</span> : null}
              {inactiveBadge ? <span className="memory-compact-inactive">{inactiveBadge}</span> : null}
              {omittedBadge}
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
          <input
            type="text"
            className="memory-title-input"
            aria-label={t("记忆标题")}
            placeholder={t("标题（留空则使用正文首行）")}
            value={editTitle}
            disabled={saving || busy}
            onChange={(event) => setEditTitle(event.currentTarget.value)}
          />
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
            ) : null}
            <MemoryRuleSwitch
              mode={editMode}
              onChange={setEditMode}
              disabled={saving || busy}
            />
          </div>
          <MemoryRuleHelp mode={editMode} />

          <MemoryRichEditor
            value={editText}
            ariaLabel={t("编辑记忆内容")}
            disabled={saving || busy}
            invalid={false}
            describedBy={editMode === "always" && editCharCount > MEMORY_ALWAYS_SOFT_LIMIT ? `memory-rule-warning-${memory.id}` : undefined}
            minHeight={132}
            autoFocus
            onChange={setEditText}
            onSave={() => {
              if (canSave) void saveEdit();
            }}
            onEscape={() => setEditing(false)}
          />

          <MemoryRuleLengthWarning
            content={editText}
            mode={editMode}
            id={`memory-rule-warning-${memory.id}`}
          />
          {memory.filePath ? (
            <MemoryFileActions path={memory.filePath} title={currentTitle} compact />
          ) : null}

          <div className="memory-edit-footer">
            <span
              className="memory-char-count settings-row-meta"
              data-over={editMode === "always" && editCharCount > MEMORY_ALWAYS_SOFT_LIMIT || undefined}
            >
              {t("{0} 字符", String(editCharCount))}
              {editMode === "always" ? ` · ${t("建议 ≤ {0}", String(MEMORY_ALWAYS_SOFT_LIMIT))}` : ""}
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
          <div className="memory-card-header">
            <div className="todo-memory-source">
              {collapsible && onToggleExpand ? (
                <button
                  type="button"
                  className="memory-action-button"
                  aria-expanded={true}
                  data-tooltip={t("收起")}
                  onClick={onToggleExpand}
                >
                  <ChevronDown size={15} aria-hidden="true" />
                  <span className="sr-only">{t("收起")}</span>
                </button>
              ) : null}
              <strong className="memory-card-title">{currentTitle}</strong>
              <MemoryModePill mode={currentMode} />
              {scopeBadge ? <span className="chip dim">{scopeBadge}</span> : null}
              {inactiveBadge ? <span className="memory-compact-inactive">{inactiveBadge}</span> : null}
              {omittedBadge}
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
              <button
                type="button"
                className="memory-action-button"
                data-tooltip={t("复制")}
                onClick={() => void copyTextWithFeedback(memory.content, toast)}
              >
                <Copy size={14} aria-hidden="true" />
                <span className="sr-only">{t("复制")}</span>
              </button>
              {canEdit ? (
                <button
                  type="button"
                  className="memory-action-button"
                  disabled={busy || offline}
                  data-tooltip={offline ? t("连接恢复后可用") : t("编辑")}
                  onClick={startEdit}
                >
                  <Pencil size={14} aria-hidden="true" />
                  <span className="sr-only">{t("编辑")}</span>
                </button>
              ) : null}
              {canDelete ? (
                <button
                  type="button"
                  className="memory-action-button danger"
                  disabled={busy || offline}
                  data-tooltip={offline ? t("连接恢复后可用") : t("删除")}
                  onClick={() => void onDelete(memory)}
                >
                  <Trash2 size={14} aria-hidden="true" />
                  <span className="sr-only">{t("删除")}</span>
                </button>
              ) : null}
            </div>
          </div>
          {memory.filePath ? (
            <div className="memory-card-path">
              <MemoryFileActions path={memory.filePath} title={currentTitle} compact />
            </div>
          ) : null}
          <MemoryMarkdown text={memory.content} />
        </>
      )}
    </div>
  );
}
