import {
  ArchiveIcon,
  BookOpenIcon,
  FileTextIcon,
  FolderIcon,
  GlobeIcon,
  LayersIcon,
  ListTodoIcon,
  PlusIcon,
  RefreshCwIcon,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import type { Memory, MemoryMode, RepoRules, Todo, UpdateMemoryParams } from "../protocol";
import { useApp } from "../state";
import { copyTextWithFeedback } from "../lib/clipboard";
import { dateTime } from "../lib/format";
import { t } from "../lib/i18n";
import { projectDisplayNames, projectName } from "../lib/personalProjects";
import { summarizeTodoTitle } from "../lib/todos";
import {
  MEMORY_ALWAYS_SOFT_LIMIT,
  computeMemoryBudget,
  memoryAlwaysCharCount,
  memoryModeLabel,
  memoryTitleOf,
  normalizeMemoryMode,
  withMemoryDraft,
} from "../lib/memoryContext";
import {
  MemoryBudgetNotice,
  MemoryRuleHelp,
  MemoryRuleLengthWarning,
  MemoryRuleSwitch,
  memoryCharLength,
  memoryHeadline,
  memoryPreview,
  memoryScopeKey,
  type MemoryScopeOption,
} from "./MemoryEditor";
import { MemoryFileActions } from "./MemoryFiles";
import { MemoryRichEditor } from "./MemoryRichEditor";
import { SettingsPage } from "./SettingsPage";

const ALL_TREE_KEY = "all";
const TODO_ALL_TREE_KEY = "todo:all";

function sortLatest(list: readonly Memory[]): Memory[] {
  return [...list].sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
}

function resolveRepoRulePath(file: string, workspacePath?: string | null): string {
  if (/^(?:\/|~\/|[A-Za-z]:[\\/])/.test(file)) return file;
  if (!workspacePath) return file;
  return `${workspacePath.replace(/[\\/]+$/, "")}/${file.replace(/^[\\/]+/, "")}`;
}

function fileNameOf(path: string): string {
  return path.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || path;
}

function MemoryModePill({ mode }: { mode: MemoryMode }) {
  return (
    <span className="memory-mode-pill" data-mode={mode}>
      {t(memoryModeLabel(mode))}
    </span>
  );
}

export function MemoriesView({ onOpenTodo }: { onOpenTodo?: (todo: Todo) => void } = {}) {
  const { bootstrap, connection, rpc, refresh, toast } = useApp();
  const agents = bootstrap?.agents ?? [];
  const projects = bootstrap?.projects ?? [];
  const todos = bootstrap?.todos ?? [];
  const memories = bootstrap?.memories ?? [];
  const legacyCount = bootstrap?.memoryLegacyCount ?? 0;

  const [selectedTreeKey, setSelectedTreeKey] = useState<string>(ALL_TREE_KEY);
  const [selectedNoteId, setSelectedNoteId] = useState<string | "new" | null>(null);
  const [search, setSearch] = useState("");
  const [editorText, setEditorText] = useState("");
  const [editorTitle, setEditorTitle] = useState("");
  const [editorMode, setEditorMode] = useState<MemoryMode>("on_demand");
  const [targetScopeKey, setTargetScopeKey] = useState<string>("global:global");
  const [baseline, setBaseline] = useState<{
    noteKey: string;
    content: string;
    title: string;
    mode: MemoryMode;
    scopeKey: string;
  }>({
    noteKey: "",
    content: "",
    title: "",
    mode: "on_demand",
    scopeKey: "global:global",
  });
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string>();
  const [repoRulesRevision, setRepoRulesRevision] = useState(0);
  const [repoRulesState, setRepoRulesState] = useState<{
    projectId: string;
    rules?: RepoRules;
    error?: string;
    loading: boolean;
  }>();
  const mutating = useRef(false);
  const offline = connection !== "online";

  const projectNames = useMemo(
    () => projectDisplayNames(projects, t("个人待办")),
    [projects],
  );
  const todoById = useMemo(() => new Map(todos.map((entry) => [entry.id, entry])), [todos]);

  const scopeOptions = useMemo<MemoryScopeOption[]>(() => {
    const list: MemoryScopeOption[] = [
      { key: "global:global", scope: "global", scopeId: "global", label: t("全局公共"), shortLabel: t("全局公共") },
    ];
    for (const project of projects) {
      const label = projectNames.get(project.id) ?? projectName(project, t("个人待办"));
      list.push({
        key: memoryScopeKey("project", project.id),
        scope: "project",
        scopeId: project.id,
        label: t("项目 · {0}", label),
        shortLabel: t("项目 · {0}", label),
      });
    }
    return list;
  }, [projectNames, projects]);

  function projectLabelFor(projectId: string): string {
    const project = projects.find((entry) => entry.id === projectId);
    if (!project) return t("已删除的项目");
    return projectNames.get(project.id) ?? projectName(project, t("个人待办"));
  }

  function scopeShortLabel(memory: Memory): string {
    if (memory.scope === "global") return t("全局公共");
    if (memory.scope === "project") {
      return t("项目 · {0}", projectLabelFor(memory.scopeId));
    }
    const todo = todoById.get(memory.scopeId);
    return todo ? t("Todo · {0}", summarizeTodoTitle(todo.title)) : t("Todo 记忆");
  }

  const normalizedQuery = search.trim().toLocaleLowerCase();

  const matchesQuery = useMemo(() => {
    return (memory: Memory) => {
      if (!normalizedQuery) return true;
      const haystack = [
        memoryTitleOf(memory),
        memory.content,
        memory.filePath ?? "",
        scopeShortLabel(memory),
        memoryModeLabel(normalizeMemoryMode(memory.mode)),
      ].join("\n").toLocaleLowerCase();
      return haystack.includes(normalizedQuery);
    };
  }, [normalizedQuery, projectNames, todoById]);

  const { countsByKey, allMatchingCount, todoMatchingCount } = useMemo(() => {
    const counts = new Map<string, number>();
    let allCount = 0;
    let todoCount = 0;
    for (const memory of memories) {
      if (!matchesQuery(memory)) continue;
      allCount += 1;
      if (memory.scope === "todo") {
        todoCount += 1;
        continue;
      }
      const key = memoryScopeKey(memory.scope, memory.scopeId);
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return { countsByKey: counts, allMatchingCount: allCount, todoMatchingCount: todoCount };
  }, [matchesQuery, memories]);

  const activeScopeOption = scopeOptions.find((option) => option.key === selectedTreeKey);
  const activeProjectId = selectedTreeKey.startsWith("project:")
    ? selectedTreeKey.slice("project:".length)
    : undefined;
  const activeProject = activeProjectId
    ? projects.find((project) => project.id === activeProjectId)
    : undefined;
  const activeProjectLabel = activeProject
    ? projectNames.get(activeProject.id) ?? projectName(activeProject, t("个人待办"))
    : undefined;
  const treeTitle = selectedTreeKey === ALL_TREE_KEY
    ? t("全部记忆")
    : selectedTreeKey === TODO_ALL_TREE_KEY
      ? t("Todo 记忆")
      : activeScopeOption?.label ?? (activeProjectId ? t("项目 · {0}", projectLabelFor(activeProjectId)) : t("全局公共"));

  const totalCountInActiveTree = useMemo(() => {
    if (selectedTreeKey === ALL_TREE_KEY) return memories.length;
    if (selectedTreeKey === TODO_ALL_TREE_KEY) return memories.filter((entry) => entry.scope === "todo").length;
    return memories.filter((entry) =>
      entry.scope !== "todo" && memoryScopeKey(entry.scope, entry.scopeId) === selectedTreeKey).length;
  }, [memories, selectedTreeKey]);

  const scopedMemories = useMemo(() => {
    const scoped = memories.filter((entry) => {
      if (selectedTreeKey === ALL_TREE_KEY) return true;
      if (selectedTreeKey === TODO_ALL_TREE_KEY) return entry.scope === "todo";
      if (entry.scope === "todo") return false;
      return memoryScopeKey(entry.scope, entry.scopeId) === selectedTreeKey;
    });
    return sortLatest(scoped.filter(matchesQuery));
  }, [matchesQuery, memories, selectedTreeKey]);

  const activeMemory = useMemo(() => {
    if (selectedNoteId === "new") return undefined;
    if (selectedNoteId) {
      const found = scopedMemories.find((entry) => entry.id === selectedNoteId);
      if (found) return found;
    }
    return scopedMemories[0];
  }, [scopedMemories, selectedNoteId]);

  const defaultCreateScopeKey = activeScopeOption?.key ?? "global:global";
  const currentScopeKey = activeMemory
    ? memoryScopeKey(activeMemory.scope, activeMemory.scopeId)
    : defaultCreateScopeKey;
  const activeKey = activeMemory ? activeMemory.id : `new:${selectedTreeKey}`;
  const isDirty = activeMemory
    ? editorText !== baseline.content
      || editorTitle !== baseline.title
      || editorMode !== baseline.mode
      || targetScopeKey !== baseline.scopeKey
    : editorText.trim() !== "" || editorTitle.trim() !== "" || editorMode !== "on_demand";

  useEffect(() => {
    const nextContent = activeMemory?.content ?? "";
    const nextTitle = activeMemory ? memoryTitleOf(activeMemory) : "";
    const nextMode = activeMemory ? normalizeMemoryMode(activeMemory.mode) : "on_demand";
    const nextScopeKey = activeMemory
      ? memoryScopeKey(activeMemory.scope, activeMemory.scopeId)
      : defaultCreateScopeKey;
    if (baseline.noteKey !== activeKey) {
      setEditorText(nextContent);
      setEditorTitle(nextTitle);
      setEditorMode(nextMode);
      setTargetScopeKey(nextScopeKey);
      setBaseline({
        noteKey: activeKey,
        content: nextContent,
        title: nextTitle,
        mode: nextMode,
        scopeKey: nextScopeKey,
      });
      setFailure(undefined);
      return;
    }
    if (activeMemory && !isDirty && (
      baseline.content !== nextContent
      || baseline.title !== nextTitle
      || baseline.mode !== nextMode
      || baseline.scopeKey !== nextScopeKey
    )) {
      setEditorText(nextContent);
      setEditorTitle(nextTitle);
      setEditorMode(nextMode);
      setTargetScopeKey(nextScopeKey);
      setBaseline({
        noteKey: activeKey,
        content: nextContent,
        title: nextTitle,
        mode: nextMode,
        scopeKey: nextScopeKey,
      });
    }
  }, [
    activeKey,
    activeMemory,
    baseline.content,
    baseline.noteKey,
    baseline.mode,
    baseline.scopeKey,
    baseline.title,
    defaultCreateScopeKey,
    isDirty,
  ]);

  useEffect(() => {
    if (!activeProjectId || connection !== "online") {
      setRepoRulesState(undefined);
      return;
    }
    let active = true;
    setRepoRulesState({ projectId: activeProjectId, loading: true });
    void rpc<RepoRules>("project.repoRules", { projectId: activeProjectId }, { quiet: true })
      .then((rules) => {
        if (active) setRepoRulesState({ projectId: activeProjectId, rules, loading: false });
      })
      .catch((error) => {
        if (active) {
          setRepoRulesState({
            projectId: activeProjectId,
            error: error instanceof Error ? error.message : t("无法检测仓库规则"),
            loading: false,
          });
        }
      });
    return () => {
      active = false;
    };
  }, [activeProjectId, connection, repoRulesRevision, rpc]);

  useEffect(() => {
    const onFocus = () => setRepoRulesRevision((value) => value + 1);
    const onVisibility = () => {
      if (document.visibilityState === "visible") onFocus();
    };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, []);

  function confirmDiscard(): boolean {
    if (!isDirty) return true;
    return window.confirm(t("当前记忆有未保存修改，确定放弃并切换？"));
  }

  function selectTreeNode(key: string) {
    if (key === selectedTreeKey && selectedNoteId !== "new") return;
    if (!confirmDiscard()) return;
    setSelectedTreeKey(key);
    setSelectedNoteId(null);
    setFailure(undefined);
  }

  function selectNote(id: string) {
    if (activeMemory?.id === id && selectedNoteId !== "new") return;
    if (!confirmDiscard()) return;
    setSelectedNoteId(id);
    setFailure(undefined);
  }

  function startNewNote() {
    if (selectedNoteId === "new" && !isDirty) return;
    if (!confirmDiscard()) return;
    setSelectedNoteId("new");
    setEditorText("");
    setEditorTitle("");
    setEditorMode("on_demand");
    setTargetScopeKey(defaultCreateScopeKey);
    setBaseline({
      noteKey: `new:${selectedTreeKey}`,
      content: "",
      title: "",
      mode: "on_demand",
      scopeKey: defaultCreateScopeKey,
    });
    setFailure(undefined);
  }

  function cancelNewNote() {
    if (!confirmDiscard()) return;
    setSelectedNoteId(null);
    setFailure(undefined);
  }

  const inheritingCount = agents.filter((agent) => agent.inheritGlobalMemory !== false).length;
  const activeMemoryTodo = activeMemory?.scope === "todo"
    ? todoById.get(activeMemory.scopeId)
    : undefined;
  const activeNoteScopeOption = scopeOptions.find((option) => option.key === currentScopeKey);

  const trimmed = editorText.trim();
  const charCount = memoryCharLength(editorText);
  const selectedTargetOption = scopeOptions.find((option) => option.key === targetScopeKey);
  // Todo scopes are not part of the "save/move to" list. Keep the current
  // scope as the target unless the user explicitly picked another option;
  // falling back to scopeOptions[0] would silently promote Todo memories to global.
  const currentMemoryTargetOption: MemoryScopeOption | undefined = activeMemory
    ? activeNoteScopeOption ?? {
        key: currentScopeKey,
        scope: activeMemory.scope,
        scopeId: activeMemory.scopeId,
        label: scopeShortLabel(activeMemory),
        shortLabel: scopeShortLabel(activeMemory),
      }
    : undefined;
  const targetOption = selectedTargetOption ?? currentMemoryTargetOption ?? scopeOptions[0];
  const scopeChanged = Boolean(activeMemory && targetOption.key !== currentScopeKey);
  const canSave = Boolean(
    !busy && !offline && trimmed && (!activeMemory || isDirty),
  );

  const editorScope = activeMemory ? activeMemory.scope : targetOption.scope;
  const editorProjectId = activeMemory?.scope === "project"
    ? activeMemory.scopeId
    : editorScope === "project"
      ? targetOption.scopeId
      : undefined;
  const editorProjectLabel = editorProjectId ? projectLabelFor(editorProjectId) : undefined;
  const editorTodoId = activeMemory?.scope === "todo"
    ? activeMemory.scopeId
    : editorScope === "todo"
      ? targetOption.scopeId
      : undefined;
  const editorProjectFromTodo = editorTodoId
    ? todoById.get(editorTodoId)?.projectId ?? undefined
    : undefined;
  const budgetMemories = useMemo(() => {
    if (!isDirty || (!editorText.trim() && !editorTitle.trim())) return memories;
    const target = activeMemory
      ? { scope: activeMemory.scope, scopeId: activeMemory.scopeId }
      : targetOption
        ? { scope: targetOption.scope, scopeId: targetOption.scopeId }
        : { scope: "global" as const, scopeId: "global" };
    return withMemoryDraft(memories, {
      id: activeMemory?.id,
      scope: target.scope,
      scopeId: target.scopeId,
      title: editorTitle.trim() || memoryHeadline(editorText),
      mode: editorMode,
      content: editorText,
    });
  }, [activeMemory, editorMode, editorText, editorTitle, isDirty, memories, targetOption]);
  const editorBudget = useMemo(
    () => computeMemoryBudget(budgetMemories, {
      todoId: editorTodoId,
      projectId: editorProjectId ?? editorProjectFromTodo,
      includeGlobal: true,
    }),
    [budgetMemories, editorProjectFromTodo, editorProjectId, editorTodoId],
  );

  const activeRepoRules = repoRulesState?.projectId === activeProjectId
    ? repoRulesState
    : undefined;
  const activeWorkspace = activeProject?.workspaceId
    ? bootstrap?.workspaces.find((workspace) => workspace.id === activeProject.workspaceId)
    : undefined;
  const activeWorkspacePath = activeRepoRules?.rules?.workspacePath
    ?? activeWorkspace?.path
    ?? null;
  const legacyArchivePath = `${bootstrap?.home ?? "~/.agenta"}/memory/_legacy`;

  async function saveCurrent() {
    if (!canSave || mutating.current) return;
    mutating.current = true;
    setBusy(true);
    setFailure(undefined);
    try {
      const resolvedTitle = editorTitle.trim() || memoryHeadline(editorText);
      if (activeMemory) {
        const params: UpdateMemoryParams = {
          id: activeMemory.id,
          title: resolvedTitle,
          mode: editorMode,
          content: editorText,
          ...(scopeChanged && targetOption ? { scope: targetOption.scope, scopeId: targetOption.scopeId } : {}),
        };
        await rpc("memory.update", params);
        setBaseline({
          noteKey: activeMemory.id,
          content: editorText,
          title: resolvedTitle,
          mode: editorMode,
          scopeKey: scopeChanged && targetOption ? targetOption.key : currentScopeKey,
        });
        if (scopeChanged && targetOption && selectedTreeKey !== ALL_TREE_KEY) {
          setSelectedTreeKey(targetOption.key);
        }
        setSelectedNoteId(activeMemory.id);
        toast(t("已更新记忆"), "success");
      } else {
        const createTarget = targetOption ?? scopeOptions[0];
        const created = await rpc<Memory>("memory.add", {
          scope: createTarget.scope,
          scopeId: createTarget.scopeId,
          title: resolvedTitle,
          mode: editorMode,
          content: editorText,
        });
        const createdKey = memoryScopeKey(created.scope, created.scopeId);
        const createdTitle = memoryTitleOf(created);
        const createdMode = normalizeMemoryMode(created.mode);
        setBaseline({
          noteKey: created.id,
          content: created.content,
          title: createdTitle,
          mode: createdMode,
          scopeKey: createdKey,
        });
        setEditorText(created.content);
        setEditorTitle(createdTitle);
        setEditorMode(createdMode);
        setTargetScopeKey(createdKey);
        if (selectedTreeKey !== ALL_TREE_KEY && createdKey !== selectedTreeKey) {
          setSelectedTreeKey(createdKey);
        }
        setSelectedNoteId(created.id);
        toast(t("已记下"), "success");
      }
    } catch (error) {
      setFailure(error instanceof Error ? t(error.message) : t("保存失败"));
    } finally {
      mutating.current = false;
      setBusy(false);
    }
  }

  async function removeCurrent() {
    if (!activeMemory || mutating.current || offline || !window.confirm(t("删除这条记忆？"))) return;
    mutating.current = true;
    setBusy(true);
    setFailure(undefined);
    try {
      await rpc("memory.delete", { id: activeMemory.id });
      setSelectedNoteId(null);
    } catch (error) {
      setFailure(error instanceof Error ? t(error.message) : t("删除失败"));
    } finally {
      mutating.current = false;
      setBusy(false);
    }
  }

  const placeholder = editorScope === "global"
    ? t("记下全局生效的常驻规则或参考资料（支持 Markdown）")
    : editorScope === "project"
      ? t("记下仅属于项目「{0}」的本地常驻规则或参考资料（不提交 Git，支持 Markdown）", editorProjectLabel ?? "")
      : t("编辑当前 Todo 专属约定或阶段工作笔记（支持 Markdown）");

  const editorHeading = selectedNoteId === "new"
    ? t("新建记忆 · {0}", targetOption.label)
    : activeMemory
      ? activeNoteScopeOption?.label ?? scopeShortLabel(activeMemory)
      : treeTitle;

  const showListScopeBadge = selectedTreeKey === ALL_TREE_KEY || selectedTreeKey === TODO_ALL_TREE_KEY;
  const activeMemoryTitle = activeMemory ? memoryTitleOf(activeMemory) : undefined;
  const currentOptionMissing = Boolean(activeMemory && !activeNoteScopeOption);

  return (
    <SettingsPage
      wide
      title={t("记忆")}
      subtitle={t("集中管理全局、项目与 Todo 三层记忆：区分常驻规则与参考资料，查看磁盘 Markdown 文件与当前会话同步状态。")}
      action={
        <div className="memories-header-actions">
          <input
            type="search"
            className="memories-search-input"
            aria-label={t("筛选记忆")}
            placeholder={t("按关键词筛选全部记忆…")}
            value={search}
            onChange={(event) => setSearch(event.currentTarget.value)}
          />
          <button
            type="button"
            className="ghost-button memories-refresh-button"
            aria-label={t("刷新")}
            data-tooltip={offline ? t("连接恢复后可用") : t("刷新")}
            disabled={offline}
            onClick={() => {
              void refresh({ memorySync: true }).catch(() => {});
              setRepoRulesRevision((value) => value + 1);
            }}
          >
            <RefreshCwIcon size={14} aria-hidden="true" />
          </button>
        </div>
      }
    >
      {legacyCount > 0 ? (
        <div
          className="memory-legacy-banner"
          role="note"
          data-memory-legacy-count={legacyCount}
        >
          <ArchiveIcon size={15} aria-hidden="true" />
          <div>
            <strong>{t("旧版记忆已归档（{0} 条，只读）", String(legacyCount))}</strong>
            <p className="settings-row-meta">
              {t("旧版 Agent 个人与小组共享记忆已导出为只读 Markdown 归档（{0}），不再注入上下文；原文件保留在磁盘，可按需查看。",
                legacyArchivePath)}
            </p>
          </div>
        </div>
      ) : null}

      {activeProject ? (
        <section className="memory-project-header" aria-label={t("项目记忆")}>
          <div className="memory-project-header-top">
            <div>
              <h2>{activeProjectLabel}</h2>
              <p className="settings-row-meta">
                {t("仓库自带的 AGENTS.md / CLAUDE.md 由运行时原生加载，无需在这里重复配置。下方管理仅属于你的个人本地项目规则与资料（不提交 Git）。")}
              </p>
            </div>
            <span
              className="memory-project-workspace"
              data-tooltip={activeWorkspacePath ?? undefined}
              data-tooltip-overflow=""
            >
              <FolderIcon size={13} aria-hidden="true" />
              <span>{activeWorkspacePath ?? t("未关联工作区目录")}</span>
            </span>
          </div>
          <div className="repo-rules-card" data-repo-rules={activeProject.id}>
            <div className="repo-rules-head">
              <strong>{t("仓库原生规则")}</strong>
              <span className="chip dim">{t("运行时原生加载，无需重复配置")}</span>
            </div>
            {offline ? (
              <p className="settings-row-meta">{t("连接恢复后可用")}</p>
            ) : !activeRepoRules || activeRepoRules.loading ? (
              <p className="settings-row-meta" role="status">{t("正在检测仓库规则…")}</p>
            ) : activeRepoRules.error ? (
              <p className="settings-row-meta">{t("无法检测仓库规则：{0}", activeRepoRules.error)}</p>
            ) : activeRepoRules.rules && activeRepoRules.rules.files.length > 0 ? (
              <ul className="repo-rules-list">
                {activeRepoRules.rules.files.map((file) => {
                  const resolved = resolveRepoRulePath(file, activeRepoRules.rules?.workspacePath);
                  const name = fileNameOf(file);
                  return (
                    <li key={resolved} className="repo-rule-row" data-repo-rule-file={resolved}>
                      <div className="repo-rule-main">
                        <strong>
                          <FileTextIcon size={13} aria-hidden="true" />
                          <span>{name}</span>
                        </strong>
                      </div>
                      <MemoryFileActions
                        path={resolved}
                        title={name}
                        showCopy={false}
                        compact
                      />
                    </li>
                  );
                })}
              </ul>
            ) : (
              <p className="settings-row-meta">
                {t("未检测到 AGENTS.md、CLAUDE.md 或 AGENTS.override.md。")}
              </p>
            )}
          </div>
        </section>
      ) : null}

      <div className="memory-workspace-split">
        <aside className="memory-tree-pane" aria-label={t("记忆层级目录")}>
          <div className="memory-tree-section">
            <button
              type="button"
              className="memory-tree-item"
              data-active={selectedTreeKey === ALL_TREE_KEY || undefined}
              onClick={() => selectTreeNode(ALL_TREE_KEY)}
            >
              <LayersIcon size={14} className="memory-tree-icon" aria-hidden="true" />
              <span className="memory-tree-label">{t("全部记忆")}</span>
              <span className="memory-tree-count">{allMatchingCount}</span>
            </button>
          </div>

          <div className="memory-tree-section">
            <div className="memory-tree-heading">{t("全局")}</div>
            <button
              type="button"
              className="memory-tree-item"
              data-active={selectedTreeKey === "global:global" || undefined}
              onClick={() => selectTreeNode("global:global")}
            >
              <GlobeIcon size={14} className="memory-tree-icon" aria-hidden="true" />
              <span className="memory-tree-label">{t("全局公共")}</span>
              <span className="memory-tree-count">{countsByKey.get("global:global") ?? 0}</span>
            </button>
          </div>

          <div className="memory-tree-section">
            <div className="memory-tree-heading">{t("项目")}</div>
            {projects.length > 0 ? projects.map((project) => {
              const key = memoryScopeKey("project", project.id);
              const label = projectNames.get(project.id) ?? projectName(project, t("个人待办"));
              return (
                <button
                  key={project.id}
                  type="button"
                  className="memory-tree-item"
                  data-active={selectedTreeKey === key || undefined}
                  data-project-id={project.id}
                  onClick={() => selectTreeNode(key)}
                >
                  <FolderIcon size={14} className="memory-tree-icon" aria-hidden="true" />
                  <span className="memory-tree-label" data-tooltip={label} data-tooltip-overflow="">{label}</span>
                  {project.archived ? <span className="memory-tree-muted-tag">{t("已归档")}</span> : null}
                  <span className="memory-tree-count">{countsByKey.get(key) ?? 0}</span>
                </button>
              );
            }) : (
              <div className="memory-tree-empty">{t("还没有项目")}</div>
            )}
          </div>

          <div className="memory-tree-section">
            <div className="memory-tree-heading">{t("任务沉淀")}</div>
            <button
              type="button"
              className="memory-tree-item"
              data-active={selectedTreeKey === TODO_ALL_TREE_KEY || undefined}
              onClick={() => selectTreeNode(TODO_ALL_TREE_KEY)}
            >
              <ListTodoIcon size={14} className="memory-tree-icon" aria-hidden="true" />
              <span className="memory-tree-label">{t("Todo 记忆")}</span>
              <span className="memory-tree-count">{todoMatchingCount}</span>
            </button>
          </div>
        </aside>

        <section className="memory-list-pane" aria-label={t("记忆条目列表")}>
          <div className="memory-list-header">
            <div className="memory-list-header-title">
              <strong>{treeTitle}</strong>
              <span className="memory-tree-count">{scopedMemories.length}</span>
            </div>
            <button
              type="button"
              className="ghost-button memory-list-add-btn"
              disabled={busy || offline}
              onClick={startNewNote}
            >
              <PlusIcon size={13} aria-hidden="true" />
              <span>{t("新建")}</span>
            </button>
          </div>

          <div className="memory-list-items" role="listbox" aria-label={treeTitle}>
            {selectedNoteId === "new" ? (
              <button
                type="button"
                role="option"
                aria-selected={true}
                className="memory-list-item"
                data-active="true"
              >
                <span className="memory-list-item-title">{t("新条目草稿")}</span>
                <span className="memory-list-item-meta">{targetOption.shortLabel ?? targetOption.label}</span>
              </button>
            ) : null}

            {scopedMemories.map((memory) => {
              const selected = activeMemory?.id === memory.id;
              const preview = memoryPreview(memory.content, 64);
              const mode = normalizeMemoryMode(memory.mode);
              return (
                <button
                  key={memory.id}
                  type="button"
                  role="option"
                  aria-selected={selected}
                  className="memory-list-item"
                  data-active={selected || undefined}
                  data-memory-id={memory.id}
                  onClick={() => selectNote(memory.id)}
                >
                  <span className="memory-list-item-title">{memoryTitleOf(memory)}</span>
                  {preview ? <span className="memory-list-item-preview">{preview}</span> : null}
                  <span className="memory-list-item-meta">
                    <MemoryModePill mode={mode} />
                    {showListScopeBadge ? (
                      <span className="memory-scope-pill" data-scope={memory.scope}>
                        {scopeShortLabel(memory)}
                      </span>
                    ) : null}
                    <span>{memory.sourceSessionId ? t("Agent") : t("手动")}</span>
                    <span>{dateTime(memory.updatedAt)}</span>
                  </span>
                </button>
              );
            })}

            {scopedMemories.length === 0 && selectedNoteId !== "new" ? (
              <div className="memory-list-empty">
                {normalizedQuery && totalCountInActiveTree > 0 ? (
                  <>
                    <p className="settings-row-meta">{t("当前层级下没有匹配的条目。")}</p>
                    {selectedTreeKey !== ALL_TREE_KEY && allMatchingCount > 0 ? (
                      <button
                        type="button"
                        className="ghost-button"
                        onClick={() => selectTreeNode(ALL_TREE_KEY)}
                      >
                        {t("查看全部匹配（{0} 条）", String(allMatchingCount))}
                      </button>
                    ) : null}
                  </>
                ) : (
                  <p className="settings-row-meta">
                    {selectedTreeKey === TODO_ALL_TREE_KEY
                      ? t("还没有 Todo 级记忆；可在任意 Todo 的「记忆」页签记下，或在此沉淀为长期规则。")
                      : t("这一层还没有记忆，可在右侧直接写第一条。")}
                  </p>
                )}
              </div>
            ) : null}
          </div>
        </section>

        <section className="memory-editor-pane" aria-label={editorHeading}>
          <div className="memories-target-bar">
            <div className="memory-pane-heading">
              <strong>{editorHeading}</strong>
              <span className="settings-row-meta">
                {activeProjectId ? (
                  t("个人本地项目规则与资料 · 仅对你生效，不提交 Git")
                ) : activeMemory?.scope === "todo" ? (
                  activeMemoryTodo
                    ? t("来自 Todo「{0}」· 可在下方迁移到项目或全局", summarizeTodoTitle(activeMemoryTodo.title))
                    : t("仅对所属 Todo 生效 · 可在下方迁移到项目或全局")
                ) : editorScope === "global" ? (
                  t("全局公共当前已对 {0}/{1} 个 Agent 生效（可在对应 Agent 页控制继承）", String(inheritingCount), String(agents.length))
                ) : (
                  t("项目记忆会在对应项目的 Todo 或独立会话中自动带入")
                )}
              </span>
            </div>

            {activeMemory?.scope === "todo" && activeMemoryTodo && onOpenTodo ? (
              <button
                type="button"
                className="ghost-button"
                onClick={() => onOpenTodo(activeMemoryTodo)}
              >
                <BookOpenIcon size={13} aria-hidden="true" />
                <span>{t("打开 Todo")}</span>
              </button>
            ) : null}
          </div>

          <div className="memory-editor-meta">
            <input
              type="text"
              className="memory-title-input"
              aria-label={t("记忆标题")}
              placeholder={t("标题（留空则使用正文首行）")}
              value={editorTitle}
              disabled={busy || offline}
              onChange={(event) => setEditorTitle(event.currentTarget.value)}
            />
            <MemoryRuleSwitch
              mode={editorMode}
              onChange={setEditorMode}
              disabled={busy || offline}
            />
          </div>
          <MemoryRuleHelp mode={editorMode} />

          <div className="memory-editor-path">
            {activeMemory?.filePath ? (
              <>
                <span className="settings-row-meta">{t("磁盘路径")}</span>
                <MemoryFileActions
                  path={activeMemory.filePath}
                  title={activeMemoryTitle}
                  compact
                />
              </>
            ) : (
              <span className="settings-row-meta">
                {t("保存后会生成磁盘 Markdown 文件，可直接用外部编辑器修改。")}
              </span>
            )}
          </div>

          <MemoryBudgetNotice budget={editorBudget} />

          <MemoryRichEditor
            value={editorText}
            placeholder={placeholder}
            ariaLabel={editorHeading}
            disabled={busy || offline}
            invalid={false}
            describedBy={editorMode === "always" && memoryAlwaysCharCount(editorText) > MEMORY_ALWAYS_SOFT_LIMIT
              ? "memory-editor-rule-warning"
              : undefined}
            minHeight={300}
            onChange={setEditorText}
            onSave={() => {
              if (canSave) void saveCurrent();
            }}
          />

          <MemoryRuleLengthWarning
            content={editorText}
            mode={editorMode}
            id="memory-editor-rule-warning"
          />
          {failure ? <p className="todo-inline-error" role="alert">{failure}</p> : null}

          <div className="memory-pane-footer">
            <div className="memory-composer-hints">
              <span
                className="memory-char-count"
                data-over={editorMode === "always" && memoryAlwaysCharCount(editorText) > MEMORY_ALWAYS_SOFT_LIMIT || undefined}
              >
                {t("{0} 字符", String(charCount))}
                {editorMode === "always" ? ` · ${t("建议 ≤ {0}", String(MEMORY_ALWAYS_SOFT_LIMIT))}` : ""}
              </span>
              <span>
                {isDirty
                  ? t("未保存 · ⌘S 保存")
                  : activeMemory
                    ? t("更新于 {0}", dateTime(activeMemory.updatedAt))
                    : t("所见即所得 · ⌘S 保存")}
              </span>
            </div>

            <div className="memory-edit-buttons">
              {activeMemory ? (
                <>
                  <label className="memory-edit-scope">
                    <span>{t("迁移到")}</span>
                    <select
                      aria-label={t("迁移到")}
                      value={targetScopeKey}
                      disabled={busy || offline}
                      onChange={(event) => setTargetScopeKey(event.currentTarget.value)}
                    >
                      {currentOptionMissing ? (
                        <option value={currentScopeKey}>{scopeShortLabel(activeMemory)}</option>
                      ) : null}
                      {scopeOptions.map((option) => (
                        <option key={option.key} value={option.key}>
                          {option.shortLabel ?? option.label}
                        </option>
                      ))}
                    </select>
                  </label>
                  <button
                    type="button"
                    className="memory-action-button"
                    onClick={() => void copyTextWithFeedback(editorText, toast)}
                  >
                    {t("复制")}
                  </button>
                  <button
                    type="button"
                    className="memory-action-button danger"
                    disabled={busy || offline}
                    data-tooltip={offline ? t("连接恢复后可用") : undefined}
                    onClick={() => void removeCurrent()}
                  >
                    {t("删除")}
                  </button>
                </>
              ) : (
                <>
                  <label className="memory-edit-scope">
                    <span>{t("保存到")}</span>
                    <select
                      aria-label={t("保存到")}
                      value={targetScopeKey}
                      disabled={busy || offline}
                      onChange={(event) => setTargetScopeKey(event.currentTarget.value)}
                    >
                      {scopeOptions.map((option) => (
                        <option key={option.key} value={option.key}>
                          {option.shortLabel ?? option.label}
                        </option>
                      ))}
                    </select>
                  </label>
                  {scopedMemories.length > 0 ? (
                    <button
                      type="button"
                      className="ghost-button"
                      disabled={busy}
                      onClick={cancelNewNote}
                    >
                      {t("取消")}
                    </button>
                  ) : null}
                </>
              )}
              <button
                type="button"
                className="primary-button"
                disabled={!canSave}
                data-tooltip={offline ? t("连接恢复后可用") : undefined}
                onClick={() => void saveCurrent()}
              >
                {activeMemory ? t(busy ? "处理中…" : "保存") : t(busy ? "处理中…" : "记下")}
              </button>
            </div>
          </div>
        </section>
      </div>
    </SettingsPage>
  );
}
