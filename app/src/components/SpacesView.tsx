import { useEffect, useEffectEvent, useId, useLayoutEffect, useRef, useState, type CSSProperties, type FormEvent, type ReactNode, type RefObject } from "react";
import {
  SPACE_LIST_DEFAULT_WIDTH,
  SPACE_LIST_MAX_WIDTH,
  SPACE_LIST_MIN_WIDTH,
  clampSpaceListWidth,
  readPaneWidths,
  writePaneWidths,
} from "../lib/paneLayout";
import { PaneResizer } from "./PaneResizer";
import type { SpaceGroup } from "../protocol/SpaceGroup";
import type { SpaceProject } from "../protocol/SpaceProject";
import type { SpaceReviewDecision } from "../protocol/SpaceReviewDecision";
import type { SpaceSnapshot } from "../protocol/SpaceSnapshot";
import type { SpaceSummary } from "../protocol/SpaceSummary";
import type { SpaceTodo } from "../protocol/SpaceTodo";
import { copyTextWithFeedback } from "../lib/clipboard";
import { dateTime, relativeTime, runtimeLabel } from "../lib/format";
import { t } from "../lib/i18n";
import { useApp } from "../state";
import { ComposeIcon, EmptyState, Modal } from "./ui";
import type { ConversationPromptHandle } from "./ConversationPrompt";
import { Markdown } from "./Markdown";
import { MarkdownField } from "./MarkdownField";
import { SearchField } from "./SearchField";
import { SpaceCollaboration, spaceRunStages as runStages, spaceTodoStages as stages } from "./SpaceCollaboration";
import { ConnectSpaceAgentButton, SpaceLocalRun } from "./SpaceLocalAgent";
import type { WorkerResultDraft } from "./SpaceWorkerSettings";
import "./spaces.css";

const followupStages = { scheduled: "已安排", waiting: "等待执行", dispatched: "已派工", cancelled: "已取消", failed: "执行失败" } as const;

type Mutation = (method: string, params: object, onSuccess?: () => void) => void;

export type SpaceManagementSection = "members" | "agents" | "groups" | "project";

type SpaceBoardNavigation = {
  projectId?: string;
  onSelectProject?: (spaceId: string, projectId: string) => void;
  management?: SpaceManagementSection;
  onManagementChange: (section?: SpaceManagementSection) => void;
  onSpaceSnapshot: (spaceId: string, snapshot: SpaceSnapshot | null) => void;
  todoId: string;
  onSelectTodo: (spaceId: string, todoId: string) => void;
  onDraftChange: (dirty: boolean) => void;
  onOpenSession: (id: string, origin: { spaceId: string; todoId: string; projectId?: string }) => void;
  resultDraftForRun: (spaceId: string, runId: string) => WorkerResultDraft;
};

// Older Hubs and saved snapshots lack project metadata.
function projectsIn(space?: SpaceSnapshot) {
  const projects: unknown = space && "projects" in space ? space.projects : undefined;
  if (!Array.isArray(projects)) return [];
  return (projects as unknown[]).flatMap((project) => {
    if (!project || typeof project !== "object" ||
      !("id" in project) || typeof project.id !== "string" ||
      !("name" in project) || typeof project.name !== "string" ||
      !("agentIds" in project) || !Array.isArray(project.agentIds) ||
      !("reviewPolicy" in project) ||
      (project.reviewPolicy !== "assignee" && project.reviewPolicy !== "two_person")) return [];
    return [{
      id: project.id, name: project.name, reviewPolicy: project.reviewPolicy,
      archived: "archived" in project && project.archived === true,
      agentIds: (project.agentIds as unknown[]).filter((id) => typeof id === "string"),
    }];
  });
}

function projectOf(record: object | undefined) {
  return record && "projectId" in record && typeof record.projectId === "string" ? record.projectId : undefined;
}

function parentOf(todo: SpaceTodo) {
  return "parentId" in todo && typeof todo.parentId === "string" ? todo.parentId : undefined;
}

type Project = ReturnType<typeof projectsIn>[number];

function NameForm({ label, action, onCreate, primary = false }: {
  label: string;
  action: string;
  primary?: boolean;
  onCreate: (name: string, reset: () => void) => void;
}) {
  const [name, setName] = useState("");
  return (
    <form className="space-actions" onSubmit={(event) => {
      event.preventDefault();
      if (name.trim()) onCreate(name.trim(), () => setName(""));
    }}>
      <input className="text-input" aria-label={t(label)} placeholder={t(label)} required value={name}
        onChange={(event) => setName(event.target.value)} />
      <button type="submit" className={primary ? "primary-button" : "ghost-button"} disabled={!name.trim()}>{t(action)}</button>
    </form>
  );
}

function TodoFields({ todo, description, doneWhen, disabled, onDescriptionChange, onDoneWhenChange, onDraft, doneWhenRef }: {
  todo?: SpaceTodo;
  description: string;
  doneWhen: string;
  disabled?: boolean;
  onDescriptionChange: (value: string) => void;
  onDoneWhenChange: (value: string) => void;
  onDraft?: () => void;
  doneWhenRef?: RefObject<ConversationPromptHandle | null>;
}) {
  const descriptionId = useId();
  const doneWhenId = useId();
  return (
    <>
      <label>{t("标题")}<input name="title" defaultValue={todo?.title} required
        onInput={(event) => event.currentTarget.setCustomValidity("")} /></label>
      <div className="space-field">
        <label htmlFor={descriptionId}>{t("描述")}</label>
        <MarkdownField id={descriptionId} className="textarea" rows={3} aria-label={t("描述")}
          value={description} disabled={disabled}
          onChange={(value) => { onDescriptionChange(value); onDraft?.(); }} />
      </div>
      <div className="space-field">
        <label htmlFor={doneWhenId}>{t("完成标准")}</label>
        <MarkdownField id={doneWhenId} ref={doneWhenRef} className="textarea" rows={2} aria-label={t("完成标准")}
          value={doneWhen} disabled={disabled}
          onChange={(value) => { onDoneWhenChange(value); onDraft?.(); }} />
      </div>
    </>
  );
}

function todoFields(event: FormEvent<HTMLFormElement>, description: string, doneWhen: string) {
  event.preventDefault();
  const fields = new FormData(event.currentTarget);
  return {
    title: String(fields.get("title") ?? "").trim(),
    description: description.trim(),
    doneWhen: doneWhen.trim(),
  };
}

function validateTodoTitle(event: FormEvent<HTMLFormElement>) {
  const input = event.currentTarget.elements.namedItem("title") as HTMLInputElement;
  if (input.value.trim()) return true;
  input.setCustomValidity(t("Todo 标题不能为空"));
  input.reportValidity();
  return false;
}

export function CreateSpaceDialog({ onClose, onCreated, returnFocus }: {
  onClose: () => void;
  onCreated: (summary: SpaceSummary) => void;
  returnFocus: RefObject<HTMLButtonElement | null>;
}) {
  const { connection, rpc } = useApp();
  const [busy, setBusy] = useState(false);
  const online = connection === "online";

  async function create(name: string) {
    if (!online || busy) return;
    setBusy(true);
    try {
      onCreated(await rpc<SpaceSummary>("space.create", { name }));
    } catch {
      // Keep the name available for retry after the RPC error.
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal title={t("新建空间")} onClose={() => { if (!busy) onClose(); }} width={440}
      initialFocus="input" returnFocus={returnFocus}>
      <fieldset className="space-create" disabled={!online || busy}>
        <NameForm label="空间名称" action="创建空间" primary onCreate={(name) => void create(name)} />
      </fieldset>
      {!online ? <p role="status">{t("连接恢复后可用")}</p> : null}
    </Modal>
  );
}

export function SpacesView({ summary, listStatus, spaceId, ...navigation }: {
  summary?: SpaceSummary;
  listStatus: "loading" | "ready" | "error";
  spaceId?: string;
} & SpaceBoardNavigation) {
  const { connection } = useApp();
  const online = connection === "online";
  return (
    <main className="spaces-view" aria-label={summary?.name ?? t("协作空间")}>
      {summary ? <SpaceBoard key={summary.id} spaceId={summary.id} name={summary.name} online={online}
        {...navigation} /> : (
        <p className="space-note" role="status">{t(!online ? "连接恢复后可用"
          : listStatus === "loading" ? "正在加载…"
          : listStatus === "error" ? "请在侧栏重试加载空间列表"
          : spaceId ? "此协作空间已不可用" : "请在侧栏选择或新建空间")}</p>
      )}
    </main>
  );
}

function SpaceBoard({ spaceId, name, online, todoId, projectId, onSelectProject, onSelectTodo,
  management, onManagementChange: setManagement, onSpaceSnapshot, onDraftChange, onOpenSession, resultDraftForRun }: {
  spaceId: string;
  name: string;
  online: boolean;
} & SpaceBoardNavigation) {
  const { rpc, toast } = useApp();
  const [space, setSpace] = useState<SpaceSnapshot>();
  const [busy, setBusy] = useState(false);
  const [needsRefresh, setNeedsRefresh] = useState(false);
  const [actionError, setActionError] = useState("");
  const [accessLost, setAccessLost] = useState(false);
  const [stage, setStage] = useState<SpaceTodo["status"] | "">("");
  const [search, setSearch] = useState("");
  const [creating, setCreating] = useState(false);
  const [parentId, setParentId] = useState<string>();
  const [creationDescription, setCreationDescription] = useState("");
  const [creationDoneWhen, setCreationDoneWhen] = useState("");
  const [showHistory, setShowHistory] = useState(false);
  const [invitation, setInvitation] = useState<{ url: string; method: string; local: boolean }>();
  const [staleDraft, setStaleDraft] = useState(false);
  const [hasDraft, setHasDraft] = useState(false);
  const [draftTodo, setDraftTodo] = useState<SpaceTodo>();
  const [editorReset, setEditorReset] = useState(0);
  const [relationshipTodoId, setRelationshipTodoId] = useState<string>();
  const dirty = useRef(false);
  const operation = useRef(false);
  const revision = useRef(0);
  const managementPanel = useRef<HTMLDivElement>(null);
  const projectHeading = useRef<HTMLHeadingElement>(null);
  const focusProject = useRef(false);
  const detailPanel = useRef<HTMLElement>(null);
  const boardRef = useRef<HTMLDivElement>(null);
  const listPaneRef = useRef<HTMLElement>(null);
  const [spaceListWidth, setSpaceListWidth] = useState<number | undefined>(() => readPaneWidths().spaceList);
  function updateSpaceListWidth(next: number | undefined) {
    setSpaceListWidth(next);
    writePaneWidths({ ...readPaneWidths(), spaceList: next });
  }
  const focusTodo = useRef(false);
  const focusRun = useRef<string>(undefined);
  const projectForm = useRef<HTMLFieldSetElement>(null);
  const creationForm = useRef<HTMLFormElement>(null);
  const [localProjectId, setLocalProjectId] = useState<string>();
  const [creatingProject, setCreatingProject] = useState(false);
  const localBookmarks = useRef(new Map<string, string>());
  const projects = projectsIn(space);
  const defaultProjectId = (space && "defaultProjectId" in space ? space.defaultProjectId : undefined) ?? projects[0]?.id;
  const requestedProject = projectId ?? (onSelectProject ? undefined : localProjectId)
    ?? projectOf(space?.todos.find((item) => item.id === todoId));
  const project: Project | undefined = projects.find((entry) => entry.id === requestedProject)
    ?? projects.find((entry) => entry.id === defaultProjectId) ?? projects[0];
  const projectUnavailable = Array.isArray(space?.projects) && Boolean(projectId && project?.id !== projectId);
  const activeProjectId = projectUnavailable ? undefined : project?.id;
  const currentProject = useRef<string | undefined | null>(activeProjectId);
  useLayoutEffect(() => {
    currentProject.current = activeProjectId;
    return () => { currentProject.current = null; };
  }, [activeProjectId]);
  const projectTodos = space?.todos.filter((item) => !project || (projectOf(item) ?? defaultProjectId) === project.id) ?? [];
  const archived = project?.archived === true;
  const activeProjects = projects.filter((entry) => !entry.archived);
  const historicalProjects = projects.filter((entry) => entry.archived);
  const projectAgents = space?.agents.filter((agent) => !project || project.agentIds.includes(agent.id)) ?? [];
  const draftInProject = draftTodo && (!project || (projectOf(draftTodo) ?? defaultProjectId) === project.id);
  const selectedTodoId = activeProjectId && !onSelectProject
    ? localBookmarks.current.get(activeProjectId) ?? todoId : todoId;
  const selectedTodo = projectTodos.find((item) => item.id === selectedTodoId);
  const todo = (draftInProject ? draftTodo : undefined) ?? selectedTodo;
  const showRelationships = Boolean(todo && relationshipTodoId === todo.id);
  const parent = todo ? projectTodos.find((item) => item.id === parentOf(todo)) : undefined;
  const children = todo ? projectTodos.filter((item) => parentOf(item) === todo.id) : [];
  const creationParent = projectTodos.find((item) => item.id === parentId);
  const runs = space?.runs.filter((run) => run.todoId === todo?.id).reverse() ?? [];
  const latestRun = runs[0];
  const activeRun = runs.find((run) => (run.status === "queued" || run.status === "running") &&
    (!project || run.todoVersion === todo?.version));
  const running = Boolean(activeRun);
  const reviewCount = projectTodos.filter((item) => item.status === "in_review").length;
  const query = search.trim().toLocaleLowerCase();
  const matchingTodos = projectTodos.filter((item) => !query || [item.title, item.description, item.doneWhen,
      space?.members.find((member) => member.id === item.assigneeId)?.name]
    .some((value) => value?.toLocaleLowerCase().includes(query)));
  const visibleTodos = matchingTodos.filter((item) => !stage || item.status === stage);
  const latestRunAtByTodo = new Map<string, string>();
  for (const run of space?.runs ?? []) {
    const previous = latestRunAtByTodo.get(run.todoId);
    if (!previous || Date.parse(run.updatedAt) > Date.parse(previous)) latestRunAtByTodo.set(run.todoId, run.updatedAt);
  }
  const locked = busy || !online;

  function markDraft(value: boolean) {
    dirty.current = value;
    setHasDraft(value);
    setDraftTodo(value && !creating ? todo : undefined);
    onDraftChange(value);
  }

  function discardCurrentDraft() {
    if (dirty.current && !window.confirm(t("放弃当前 Todo 草稿？"))) return false;
    markDraft(false);
    return true;
  }

  function selectProject(id: string) {
    if (id !== activeProjectId) focusProject.current = true;
    if (onSelectProject) onSelectProject(spaceId, id);
    else {
      setManagement(undefined);
      setLocalProjectId(id);
    }
  }

  function openRelatedTodo(id: string, runId?: string) {
    if (!discardCurrentDraft()) return;
    if (staleDraft) void run(() => read(true));
    focusTodo.current = true;
    focusRun.current = runId;
    selectTodo(id);
    if (!visibleTodos.some((entry) => entry.id === id)) {
      setStage("");
      setSearch("");
    }
    setCreating(false);
  }

  function openExecutionRecord(todoId: string, runId: string) {
    if (todoId !== todo?.id) {
      openRelatedTodo(todoId, runId);
    } else if (showRelationships) {
      focusTodo.current = true;
      focusRun.current = runId;
      setRelationshipTodoId(undefined);
    } else {
      document.getElementById(`space-run-${runId}`)?.focus();
    }
  }

  function startCreating(parentId?: string) {
    if (creating || !discardCurrentDraft()) return;
    setCreationDescription("");
    setCreationDoneWhen("");
    setParentId(parentId);
    setCreating(true);
  }

  function selectTodo(id: string) {
    setRelationshipTodoId(undefined);
    if (activeProjectId && !onSelectProject) localBookmarks.current.set(activeProjectId, id);
    onSelectTodo(spaceId, id);
  }

  // Only navigation resets the editor. A snapshot can supply the default
  // project after the board has already opened through the legacy entry.
  const projectRoute = projectId ?? localProjectId;
  useLayoutEffect(() => {
    setCreating(false);
    setParentId(undefined);
    setCreatingProject(false);
    setStage("");
    setSearch("");
    setInvitation(undefined);
    setStaleDraft(false);
    setHasDraft(false);
    setDraftTodo(undefined);
    setRelationshipTodoId(undefined);
    dirty.current = false;
  }, [projectRoute]);

  useLayoutEffect(() => {
    if (!focusProject.current || !activeProjectId) return;
    focusProject.current = false;
    projectHeading.current?.focus();
  }, [activeProjectId]);

  useLayoutEffect(() => {
    if (creating && !management) creationForm.current?.querySelector("input")?.focus();
  }, [creating, management]);

  useLayoutEffect(() => {
    if (creatingProject) projectForm.current?.querySelector("input")?.focus();
  }, [creatingProject]);

  useLayoutEffect(() => {
    const panel = detailPanel.current;
    if (panel) panel.scrollTop = 0;
    if (!focusTodo.current || !todo?.id || creating) return;
    focusTodo.current = false;
    const record = focusRun.current ? document.getElementById(`space-run-${focusRun.current}`) : undefined;
    focusRun.current = undefined;
    (record ?? panel?.querySelector<HTMLElement>(".space-todo-heading h2"))?.focus();
  }, [todo?.id, creating, showRelationships]);

  const clearDraftOnLeave = useEffectEvent(() => onDraftChange(false));
  useLayoutEffect(() => () => clearDraftOnLeave(), []);

  function applySnapshot(snapshot: SpaceSnapshot, discardDraft = false) {
    setNeedsRefresh(false);
    setAccessLost(false);
    setSpace(snapshot);
    onSpaceSnapshot(spaceId, snapshot);
    const version = snapshot.todos.find((item) => item.id === todo?.id)?.version;
    setStaleDraft(!discardDraft && dirty.current && !!todo && !creating && version !== todo.version);
  }

  function handleFailure(error: unknown) {
    const message = error instanceof Error ? error.message : "请刷新空间后重试。";
    if (message === "协作空间成员权限已失效，请向空间所有者索取新邀请。") {
      setAccessLost(true);
      onSpaceSnapshot(spaceId, null);
    }
    setActionError(message);
    setNeedsRefresh(true);
  }

  const shouldSync = useEffectEvent((initial: boolean) =>
    !operation.current && (initial || (!management && !needsRefresh && !staleDraft && !creating))
  );
  const applySyncedSnapshot = useEffectEvent((snapshot: SpaceSnapshot) => applySnapshot(snapshot));

  useEffect(() => {
    if (!online) return;
    let current = true;
    let pending = false;
    async function sync(initial = false) {
      if (pending || !shouldSync(initial) || (!initial && document.visibilityState !== "visible")) return;
      const startedAt = revision.current;
      pending = true;
      try {
        const snapshot = await rpc<SpaceSnapshot>("space.get", { spaceId });
        if (current && startedAt === revision.current) applySyncedSnapshot(snapshot);
      } catch (error) {
        if (current && startedAt === revision.current) handleFailure(error);
      } finally {
        pending = false;
      }
    }
    const onVisible = () => { void sync(); };
    void sync(true);
    const timer = window.setInterval(onVisible, 5000);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      current = false;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [rpc, spaceId, projectId, online]);

  const hasManagementPanel = Boolean(space && !projectUnavailable && !accessLost);
  useEffect(() => {
    if (!management || !hasManagementPanel) return;
    const section = managementPanel.current?.querySelector(`[data-section="${management}"]`);
    section?.scrollIntoView({ block: "start" });
    if (management === "members") section?.querySelector("h2")?.focus({ preventScroll: true });
  }, [management, hasManagementPanel]);

  async function read(discardDraft = false) {
    const snapshot = await rpc<SpaceSnapshot>("space.get", { spaceId });
    if (discardDraft) markDraft(false);
    applySnapshot(snapshot, discardDraft);
  }

  async function run(work: () => Promise<void>) {
    if (operation.current || !online) return;
    operation.current = true;
    // An older background read must never replace the result of a user action.
    revision.current++;
    setBusy(true);
    setActionError("");
    try {
      await work();
    } catch (error) {
      handleFailure(error);
      if (error instanceof Error && error.message === "Todo 版本冲突，请刷新后重试") {
        try {
          await read();
        } catch (refreshError) {
          handleFailure(refreshError);
        }
      }
    } finally {
      operation.current = false;
      setBusy(false);
    }
  }

  function runRefresh() {
    return run(read);
  }

  const mutate: Mutation = (method, params, onSuccess) => {
    const todoMutation = method.startsWith("space.todo");
    if (needsRefresh || (todoMutation && (staleDraft || archived))) return;
    void run(async () => {
      const result = await rpc<SpaceTodo | undefined>(method, { ...params, spaceId });
      if (currentProject.current === activeProjectId) {
        if (todoMutation && !method.endsWith("Followup")) markDraft(false);
        onSuccess?.();
        if (method === "space.todoCreate") {
          if (result) setSpace((current) => current && { ...current, todos: [...current.todos, result] });
          setCreating(false);
          setStage("");
          setSearch("");
          focusTodo.current = true;
          selectTodo(result?.id ?? "");
        }
      }
      await read();
    });
  };

  function invite(method: "space.invite" | "space.agentInvite", params?: object, onSuccess?: () => void) {
    void run(async () => {
      const reply = await rpc<{ url: string }>(method, { ...params, spaceId, projectId: activeProjectId });
      if (currentProject.current !== activeProjectId) return;
      const link = new URL(reply.url);
      if (activeProjectId) link.searchParams.set("project", activeProjectId);
      const url = link.href;
      const local = ["127.0.0.1", "localhost", "[::1]"].includes(link.hostname);
      setInvitation({ url, method, local });
      onSuccess?.();
      await copyTextWithFeedback(url, toast, "邀请链接已复制");
    });
  }

  const relatedTodoActions = todo && project && (parent || !archived) ? (
    <div className="space-actions">
      {parent ? <button className="ghost-button" disabled={busy} type="button"
        onClick={() => openRelatedTodo(parent.id)}>{t("上级 Todo")} · {parent.title}</button> : null}
      {!archived ? <button className="ghost-button" disabled={locked || needsRefresh || staleDraft} type="button"
        onClick={() => startCreating(todo.id)}>{t("新建子 Todo")}</button> : null}
    </div>
  ) : undefined;

  return (
    <>
      <header className="space-header">
        <div className="space-heading">
          <span className="settings-row-meta">{t(management === "members" ? "成员与设置" : "协作空间")}</span>
          <h1 ref={projectHeading} tabIndex={-1}>
            {project && !projectUnavailable && !accessLost && management !== "members" ? `${name} / ${project.name}` : name}
          </h1>
          {archived && !accessLost ? <span className="settings-row-meta">{t("已归档")}</span> : null}
        </div>
        <div className="space-actions">
          {project && !accessLost ? (
            <label className="space-actions">
              <span className="settings-row-meta">{t("切换项目")}</span>
              <select value={projectUnavailable ? "" : project.id} disabled={busy}
              onChange={(event) => {
                if (discardCurrentDraft()) selectProject(event.target.value);
                else event.currentTarget.value = projectUnavailable ? "" : project.id;
              }}>
              {projectUnavailable ? <option value="" disabled>{t("此协作项目暂不可用")}</option> : null}
              {activeProjects.map((entry) => <option key={entry.id} value={entry.id}>{entry.name}</option>)}
              {showHistory || archived ? (
                <optgroup label={t("已归档项目")}>
                  {historicalProjects.map((entry) => <option key={entry.id} value={entry.id}>{entry.name}</option>)}
                </optgroup>
              ) : null}
              </select>
            </label>
          ) : null}
          {historicalProjects.length > 0 && !archived && !accessLost ? (
            <button className="ghost-button" type="button" aria-pressed={showHistory}
              onClick={() => setShowHistory(!showHistory)}>{t("已归档项目")}</button>
          ) : null}
          {project && space?.role === "owner" && !accessLost ? (
            <button className="ghost-button" disabled={locked || needsRefresh} onClick={() => {
              if (creatingProject || discardCurrentDraft()) {
                setCreating(false);
                setCreatingProject(!creatingProject);
              }
            }}>{t(creatingProject ? "取消" : "新建项目")}</button>
          ) : null}
          <button className="ghost-button space-refresh" disabled={locked} onClick={() => void run(read)}>{t("刷新")}</button>
          <button className="ghost-button" disabled={!space || busy || projectUnavailable || accessLost} onClick={() => setManagement(management ? undefined : "members")}>
            {t(management ? "返回 Todo" : "管理空间")}
          </button>
          {!management && !archived && !accessLost ? (
            <button type="button" className="primary-button" disabled={!space || locked || needsRefresh || staleDraft || projectUnavailable || creating}
              onClick={() => startCreating()}><ComposeIcon />{t("新建 Todo")}</button>
          ) : null}
        </div>
      </header>
      {creatingProject && !accessLost ? (
        <fieldset ref={projectForm} className="space-create-project" disabled={locked || needsRefresh}>
          <NameForm label="项目名称" action="创建项目" primary onCreate={(projectName, reset) => void run(async () => {
            const created = await rpc<SpaceProject>("space.projectCreate", { spaceId, name: projectName });
            if (currentProject.current === activeProjectId) {
              reset();
              setCreatingProject(false);
              setSpace((current) => current && { ...current, projects: [...current.projects, created] });
              selectProject(created.id);
            }
            await read();
          })} />
        </fieldset>
      ) : null}
      {project && !projectUnavailable && !management && !accessLost ? (
        <div className="space-project-actions space-actions">
          <button className="ghost-button" disabled={busy} onClick={() => setManagement("agents")}>
            {t("执行成员")} · {projectAgents.filter((agent) => agent.active).length}
          </button>
          {space?.role === "owner" ? <>
            <button className="ghost-button" disabled={busy} onClick={() => setManagement("members")}>{t("邀请成员")}</button>
            <button className="ghost-button" disabled={busy} onClick={() => setManagement("project")}>{t("项目设置")}</button>
          </> : null}
        </div>
      ) : null}
      {!online ? <p className="space-note" role="status">{t("连接恢复后可用")}</p>
        : !space && !needsRefresh ? <p className="space-note" role="status">{t("正在加载…")}</p> : null}
      {needsRefresh || staleDraft || actionError ? (
        <div className="space-note space-actions todo-inline-error" role="alert">
          <span>{t(staleDraft && !accessLost ? "Todo 已更新，当前草稿仍保留。" : actionError || "请刷新空间后重试。")}</span>
          {hasDraft && staleDraft && !accessLost ? (
            <button className="ghost-button" disabled={locked}
              onClick={() => void run(() => read(true))}>{t("放弃草稿并刷新")}</button>
          ) : null}
        </div>
      ) : null}
      {projectUnavailable ? <p className="space-note" role="status">{t("此协作项目暂不可用")}</p> : null}
      {space && !projectUnavailable ? (
        <div
          ref={boardRef}
          className="space-board"
          style={spaceListWidth !== undefined ? ({ "--space-list-user-width": `${spaceListWidth}px` } as CSSProperties) : undefined}
          hidden={Boolean(management) || accessLost}
        >
          <section ref={listPaneRef} className="space-list" aria-label={t("全部 Todo")}>
            <div className="space-actions space-list-top" role="group" aria-label={t("筛选 Todo")}>
              <button className="tab" aria-pressed={!stage} onClick={() => setStage("")}>{t("全部 Todo")}</button>
              <button className="tab" aria-pressed={stage === "in_review"} onClick={() => {
                setStage("in_review");
                if (!locked && !creating && !dirty.current && todo?.status !== "in_review") {
                  selectTodo(matchingTodos.find((item) => item.status === "in_review")?.id ?? "");
                }
              }}>{t("待验收")} · {reviewCount}</button>
              <div className="space-actions space-list-filters">
                <SearchField className="list-search space-list-query" label={t("搜索 Todo")} value={search}
                  clearOnEscape onChange={setSearch}>
                  <span className="list-search-icon" aria-hidden="true" />
                </SearchField>
                <select aria-label={t("阶段")} value={stage} onChange={(event) => setStage(event.target.value as typeof stage)}>
                  <option value="">{t("全部阶段")}</option>
                  {Object.entries(stages).map(([value, label]) => <option key={value} value={value}>{t(label)}</option>)}
                </select>
              </div>
            </div>
            {!visibleTodos.length ? <p className="space-note">{t(query || stage ? "没有符合筛选条件的 Todo" : "还没有 Todo")}</p> : null}
            {visibleTodos.map((item) => {
              const latestRunAt = latestRunAtByTodo.get(item.id);
              const activityAt = latestRunAt && Date.parse(latestRunAt) > Date.parse(item.updatedAt)
                ? latestRunAt : item.updatedAt;
              return (
                <button type="button" key={item.id} disabled={busy} aria-current={!creating && selectedTodoId === item.id || undefined}
                  className={`todo-row${!creating && selectedTodoId === item.id ? " selected" : ""}`}
                  onClick={() => {
                    if (item.id === selectedTodoId && !creating) return;
                    if (!discardCurrentDraft()) return;
                    if (staleDraft) void run(() => read(true));
                    selectTodo(item.id);
                    setCreating(false);
                  }}>
                  <strong className="todo-title" data-tooltip={item.title} data-tooltip-overflow="">{item.title}</strong>
                  <span className="todo-meta"><span className={`chip ${item.status === "in_review" ? "orange" : "dim"}`}>{t(space.runs.some((run) =>
                    run.todoId === item.id && (!project || run.todoVersion === item.version) && run.awaitingStart && run.status === "running") ? "待接单" : stages[item.status])}</span>
                    <span>{space.members.find((member) => member.id === item.assigneeId)?.name ?? t("未指派")}</span>
                    <time className="space-todo-time" dateTime={activityAt} data-tooltip={dateTime(activityAt)}>{relativeTime(activityAt)}</time>
                  </span>
                </button>
              );
            })}
          </section>
          <PaneResizer
            className="pane-resizer-space-list"
            label={t("调整列表宽度")}
            value={spaceListWidth ?? SPACE_LIST_DEFAULT_WIDTH}
            min={SPACE_LIST_MIN_WIDTH}
            max={SPACE_LIST_MAX_WIDTH}
            measure={() => listPaneRef.current?.getBoundingClientRect().width}
            onResize={(next) => {
              const clamped = clampSpaceListWidth(next, boardRef.current?.getBoundingClientRect().width);
              updateSpaceListWidth(clamped);
            }}
            onReset={() => updateSpaceListWidth(undefined)}
          />
          <section ref={detailPanel} className="space-detail">
            {creating ? (
              <form ref={creationForm} className="space-fields" onChange={() => markDraft(true)} onSubmit={(event) => {
                const fields = todoFields(event, creationDescription, creationDoneWhen);
                if (validateTodoTitle(event) && (!parentId || creationParent)) {
                  mutate("space.todoCreate", { ...fields, projectId: activeProjectId, parentId });
                }
              }}>
                <h2>{t(parentId ? "新建子 Todo" : "新建 Todo")}</h2>
                {creationParent ? <p className="settings-row-meta">{t("上级 Todo")} · {creationParent.title}</p> : null}
                {archived ? <p role="status">{t("项目已归档。恢复项目后可继续创建 Todo。")}</p> : null}
                <fieldset className="space-fields" disabled={locked || needsRefresh || archived}>
                  <TodoFields description={creationDescription} doneWhen={creationDoneWhen}
                    disabled={locked || needsRefresh || archived}
                    onDescriptionChange={setCreationDescription} onDoneWhenChange={setCreationDoneWhen}
                    onDraft={() => markDraft(true)} />
                </fieldset>
                <div className="space-actions">
                  <button className="primary primary-button" disabled={locked || needsRefresh || archived || Boolean(parentId && !creationParent)}>{t("创建 Todo")}</button>
                  <button type="button" className="ghost-button" disabled={busy}
                    onClick={() => { if (discardCurrentDraft()) setCreating(false); }}>{t("取消")}</button>
                </div>
              </form>
            ) : todo ? (
              <>
                <div className="tabs space-detail-tabs" role="group" aria-label={t("Todo 详情")}>
                  <button type="button" className={`tab${showRelationships ? "" : " active"}`} aria-pressed={!showRelationships}
                    onClick={() => setRelationshipTodoId(undefined)}>{t("概览")}</button>
                  <button type="button" className={`tab${showRelationships ? " active" : ""}`} aria-pressed={showRelationships}
                    onClick={() => setRelationshipTodoId(todo.id)}>{t("协作关系")}</button>
                </div>
                <div className="space-fields space-detail-overview" hidden={showRelationships}>
                  <SpaceTodoDetail key={`${todo.id}:${todo.version}:${editorReset}`} todo={todo} space={space} project={project} latestRun={activeRun ?? latestRun}
                    archived={archived} running={running} disabled={locked || needsRefresh || staleDraft} hasDraft={hasDraft}
                    onDiscard={() => { if (discardCurrentDraft()) setEditorReset((current) => current + 1); }}
                    onDraft={() => markDraft(true)} onManage={setManagement} mutate={mutate}>
                    {!showRelationships ? relatedTodoActions : null}
                  </SpaceTodoDetail>
                  {project && "followups" in space && Array.isArray(space.followups) ? (
                    <SpaceTodoFollowups key={todo.id} todo={todo} entries={space.followups}
                      agents={projectAgents} readOnly={archived} disabled={locked || needsRefresh || staleDraft || hasDraft} mutate={mutate} />
                  ) : null}
                  {latestRun ? (
                    <section className="space-fields" aria-label={t("执行记录")}>
                      <h3>{t("执行记录")}</h3>
                      {runs.map((run) => (
                        <div key={run.id} id={`space-run-${run.id}`} className="space-group" tabIndex={-1}>
                          <SpaceRow title={space.agents.find((agent) => agent.id === run.agentId)?.name ?? t("Agent")}
                            meta={[
                              t(run.awaitingStart && run.status === "running" ? "待接单" : runStages[run.status]),
                              space.members.find((member) => member.id === space.agents.find((agent) => agent.id === run.agentId)?.memberId)?.name,
                              dateTime(run.updatedAt),
                            ].filter(Boolean).join(" · ")} />
                          {run.result ? <div className="space-text space-markdown"><Markdown text={run.result} /></div> : null}
                          {run.id === latestRun.id ? (
                            <SpaceLocalRun key={run.id} spaceId={spaceId} runId={run.id}
                              disabled={locked || needsRefresh || staleDraft || archived}
                              onOpenSession={(id) => onOpenSession(id, { spaceId, todoId: run.todoId, projectId: activeProjectId })}
                              resultDraft={resultDraftForRun(spaceId, run.id)}
                              onUpdated={runRefresh} />
                          ) : null}
                        </div>
                      ))}
                    </section>
                  ) : null}
                </div>
                {showRelationships ? (
                  <div className="space-fields space-relationship-view">
                    <h2>{todo.title}</h2>
                    <SpaceCollaboration space={space} todo={selectedTodo ?? todo} children={project ? children : []}
                      onOpenTodo={busy ? undefined : openRelatedTodo} onOpenRun={busy ? undefined : openExecutionRecord}
                      tools={relatedTodoActions} />
                  </div>
                ) : null}
              </>
            ) : <EmptyState icon="tasks" title={t(visibleTodos.length ? "选择一条空间 Todo"
              : archived ? "还没有 Todo" : project ? "在此项目新建共享 Todo" : "在此空间新建共享 Todo")} />}
          </section>
        </div>
      ) : null}
      {space && !projectUnavailable && management && !accessLost ? (
        <div ref={managementPanel} key={`management:${activeProjectId}`} className="space-management">
          <div className="space-management-fields">
            <fieldset className="space-fields" disabled={locked || needsRefresh}>
              {project && space.role === "owner" ? (
                <ProjectSettings key={`${project.id}:${project.name}:${project.reviewPolicy}:${project.archived}`} project={project} canArchive={project.id !== defaultProjectId} mutate={mutate} />
              ) : null}
              <section className="space-fields" data-section="members">
                <h2 tabIndex={-1}>{t("成员")}</h2>
                {project ? <p className="settings-row-meta">{t("加入「{0}」后可查看空间内的所有项目。", name)}</p> : null}
                {space.role === "owner" ? <NameForm label="成员显示名" action="邀请并复制链接"
                  onCreate={(name, reset) => invite("space.invite", { name }, reset)} /> : null}
                {invitation?.local && invitation.method === "space.invite" ? <LocalInvitationNote /> : null}
                {space.members.map((member) => (
                  <SpaceRow key={member.id} title={member.name}
                    meta={t(member.role === "owner" ? "空间所有者" : "成员") + (member.active ? "" : ` · ${t("已撤销")}`)}>
                    {space.role === "owner" && member.active && member.role !== "owner" ? (
                      <Revoke name={member.name} onRevoke={() => mutate("space.memberRevoke", { memberId: member.id })} />
                    ) : null}
                  </SpaceRow>
                ))}
              </section>
              <section className="space-fields" data-section="agents">
                <h2>{t(project ? "执行成员" : "团队 Agent")}</h2>
                <div className="space-actions space-agent-actions">
                  {!archived ? <>
                    <ConnectSpaceAgentButton spaceId={spaceId} projectId={activeProjectId} projectName={project?.name} disabled={locked || needsRefresh} onConnected={runRefresh} />
                    <button className="ghost-button space-agent-invite" type="button" onClick={() => invite("space.agentInvite")}>{t("复制 Agent 接入邀请")}</button>
                  </> : null}
                </div>
                {invitation?.local && invitation.method === "space.agentInvite" ? <LocalInvitationNote /> : null}
                {projectAgents.map((agent) => (
                  <SpaceRow key={agent.id} title={agent.name}
                    meta={[space.members.find((member) => member.id === agent.memberId)?.name, t(runtimeLabel[agent.runtime]),
                      t(!agent.active ? "已撤销" : agent.online ? "在线" : "离线")].filter(Boolean).join(" · ")}>
                    {agent.active && (space.role === "owner" || agent.memberId === space.actorId) ? (
                      <Revoke name={agent.name} onRevoke={() => mutate("space.agentRevoke", { agentId: agent.id })} />
                    ) : null}
                  </SpaceRow>
                ))}
              </section>
              {!project ? <section className="space-fields" data-section="groups">
                <h2>{t("小组")}</h2>
                {space.role === "owner" ? <NameForm label="小组名称" action="新建小组"
                  onCreate={(name, reset) => mutate("space.groupCreate", { name }, reset)} /> : null}
                {space.groups.map((group) => (
                  <GroupAgents key={group.id + ":" + group.agentIds.join(",")} group={group} space={space} mutate={mutate} />
                ))}
              </section> : null}
            </fieldset>
            {invitation && (management === "members" && invitation.method === "space.invite" ||
              management === "agents" && invitation.method === "space.agentInvite" && !archived) ? (
              <button className="ghost-button" type="button"
                onClick={() => void copyTextWithFeedback(invitation.url, toast, "邀请链接已复制")}>{t("再次复制上次邀请")}</button>
            ) : null}
          </div>
        </div>
      ) : null}
    </>
  );
}

function ProjectSettings({ project, canArchive, mutate }: { project: Project; canArchive: boolean; mutate: Mutation }) {
  return (
    <form className="space-fields" data-section="project" onSubmit={(event) => {
      event.preventDefault();
      const fields = new FormData(event.currentTarget);
      const name = String(fields.get("name") ?? "").trim();
      if (name) mutate("space.projectUpdate", { projectId: project.id, name, reviewPolicy: fields.get("reviewPolicy") });
    }}>
      <h2>{t("项目设置")}</h2>
      <label>{t("项目名称")}<input name="name" defaultValue={project.name} required /></label>
      <label>{t("验收策略")}
        <select name="reviewPolicy" defaultValue={project.reviewPolicy}>
          <option value="assignee">{t("负责人验收")}</option>
          <option value="two_person">{t("双人验收")}</option>
        </select>
      </label>
      <div className="space-actions">
        <button type="submit" className="ghost-button">{t("保存项目设置")}</button>
        {canArchive ? <button type="button" className="ghost-button" onClick={() => {
          if (project.archived || window.confirm(t("归档「{0}」？Todo 和执行记录仍可从历史查看。", project.name))) {
            mutate("space.projectUpdate", { projectId: project.id, archived: !project.archived });
          }
        }}>{t(project.archived ? "恢复项目" : "归档项目")}</button> : null}
      </div>
    </form>
  );
}

function LocalInvitationNote() {
  return <p className="settings-row-meta" role="status">{t("此邀请仅在当前设备有效。跨设备邀请需要配置专用 HTTPS 地址。")}</p>;
}

function SpaceRow({ title, meta, children }: { title: string; meta: string; children?: ReactNode }) {
  return <div className="space-row"><div><strong>{title}</strong><div className="settings-row-meta">{meta}</div></div>{children}</div>;
}

function Revoke({ name, onRevoke }: { name: string; onRevoke: () => void }) {
  const label = t("撤销 {0} 的访问权限", name);
  return <button type="button" className="ghost-button danger" aria-label={label}
    onClick={() => { if (window.confirm(label + "?")) onRevoke(); }}>{t("撤销")}</button>;
}

function GroupAgents({ group, space, mutate }: { group: SpaceGroup; space: SpaceSnapshot; mutate: Mutation }) {
  const [ids, setIds] = useState(group.agentIds);
  const agents = space.agents.filter((agent) => agent.active);
  return (
    <form className="space-group space-fields" onSubmit={(event) => {
      event.preventDefault();
      mutate("space.groupSetAgents", { groupId: group.id, agentIds: agents.filter((agent) => ids.includes(agent.id)).map((agent) => agent.id) });
    }}>
      <strong>{group.name}</strong>
      {space.role === "owner" ? (
        <>
          {agents.map((agent) => (
            <label className="space-check" key={agent.id}>
              <input type="checkbox" checked={ids.includes(agent.id)} onChange={(event) => {
                setIds(event.target.checked ? [...ids, agent.id] : ids.filter((id) => id !== agent.id));
              }} />
              {agent.name} · {t(agent.online ? "在线" : "离线")}
            </label>
          ))}
          <button className="ghost-button">{t("保存小组成员")}</button>
        </>
      ) : <span>{agents.filter((agent) => ids.includes(agent.id)).map((agent) => agent.name).join(" · ")}</span>}
    </form>
  );
}

function SpaceTodoDetail({ todo, space, project, latestRun, archived, running, disabled, hasDraft,
  onDraft, onDiscard, onManage, mutate, children }: {
  todo: SpaceTodo;
  space: SpaceSnapshot;
  project?: Project;
  latestRun?: SpaceSnapshot["runs"][number];
  archived: boolean;
  running: boolean;
  disabled: boolean;
  hasDraft: boolean;
  onDraft: () => void;
  onDiscard: () => void;
  onManage: (section: SpaceManagementSection) => void;
  mutate: Mutation;
  children?: ReactNode;
}) {
  const formId = useId();
  const [feedback, setFeedback] = useState("");
  const [result, setResult] = useState("");
  const [description, setDescription] = useState(todo.description ?? "");
  const [doneWhen, setDoneWhen] = useState(todo.doneWhen ?? "");
  const doneWhenRef = useRef<ConversationPromptHandle | null>(null);
  const [assigneeId, setAssigneeId] = useState(todo.assigneeId ?? "");
  const [criteriaMissing, setCriteriaMissing] = useState(false);
  const [groupId, setGroupId] = useState("");
  const [agentId, setAgentId] = useState("");
  const scope = { todoId: todo.id, version: todo.version };
  const manual = todo.status === "open" || todo.status === "in_progress";
  const editable = !archived && manual;
  const activeAgents = space.agents.filter((agent) => agent.active && (!project || project.agentIds.includes(agent.id)));
  const readyGroups = space.groups.filter((entry) =>
    activeAgents.some((agent) => agent.online && entry.agentIds.includes(agent.id)));
  const group = project ? undefined : groupId ? space.groups.find((entry) => entry.id === groupId)
    : space.groups.length === 1 ? space.groups[0] : readyGroups.length === 1 ? readyGroups[0] : undefined;
  const groupAgents = project ? activeAgents : activeAgents.filter((agent) => group?.agentIds.includes(agent.id));
  const onlineAgents = groupAgents.filter((agent) => agent.online);
  const candidates = groupAgents;
  const selectedAgent = agentId ? candidates.find((agent) => agent.id === agentId)
    : onlineAgents.length === 1 ? onlineAgents[0] : undefined;
  const activeMembers = space.members.filter((member) => member.active);
  const dispatchHelp = project ? !activeAgents.length ? "可先自己推进，或为此项目添加 Agent。"
    : !onlineAgents.length ? "项目 Agent 当前离线。可等待设备上线，或自己推进。" : undefined
    : !activeAgents.length ? "接入团队 Agent 后即可派工。"
    : !space.groups.length ? "创建小组并添加获授权的 Agent 后即可派工。"
    : group && !groupAgents.length ? "请先为所选小组添加 Agent。"
    : group && !onlineAgents.length ? "所选小组的 Agent 均离线。"
    : !group && !readyGroups.length ? "暂无含在线 Agent 的小组。"
    : undefined;
  const manageDispatch: SpaceManagementSection = !activeAgents.length || (groupAgents.length > 0 && !onlineAgents.length)
    || project ? "agents" : "groups";
  const assignee = space.members.find((member) => member.id === todo.assigneeId);
  const inactiveAssignee = Boolean(assigneeId && assigneeId !== todo.assigneeId &&
    !activeMembers.some((member) => member.id === assigneeId));
  const contributor = space.agents.find((agent) => agent.id === todo.submittedBy)?.memberId ?? todo.submittedBy;
  const reviewPolicy = ("submittedReviewPolicy" in todo ? todo.submittedReviewPolicy : undefined) ?? project?.reviewPolicy;
  const assigneeReviews = reviewPolicy === "assignee";
  const reviewerId = assignee?.active ? assignee.id : undefined;
  const contributorActive = activeMembers.some((member) => member.id === contributor);
  const canReview = assigneeReviews ? reviewerId === space.actorId : contributorActive && contributor !== space.actorId;
  const missingReviewer = todo.status === "in_review" && assigneeReviews && !reviewerId;
  const canFinish = project?.reviewPolicy === "assignee" && reviewerId === space.actorId && assigneeId === reviewerId && !running;
  const currentAgent = space.agents.find((agent) => agent.id === latestRun?.agentId);
  const workerOwner = space.members.find((member) => member.id === currentAgent?.memberId)?.name ?? currentAgent?.name ?? t("Agent");
  const review = (decision: SpaceReviewDecision) => mutate("space.todoReview", {
    ...scope, decision, feedback: feedback.trim() || undefined,
  });

  return (
    <div className="space-fields">
      <header className="space-todo-heading">
        <h2 tabIndex={-1}>{todo.title}</h2>
        <div className="space-actions">
          <span className={`chip ${todo.status === "in_review" ? "orange" : "dim"}`}>{t(stages[todo.status])}</span>
          <span className="settings-row-meta">{t("负责人：{0}", assignee?.name ?? t("未指派"))}</span>
          {hasDraft ? <button type="button" className="ghost-button" onClick={onDiscard}>{t("放弃修改")}</button> : null}
          {editable && !running ? (
            <div className="space-actions space-todo-actions">
              <button type="submit" form={formId} className="ghost-button" disabled={disabled || inactiveAssignee}>{t("保存")}</button>
              <button type="submit" form={formId} className="primary-button" disabled={disabled || inactiveAssignee}
                value={todo.status === "open" ? "in_progress" : "in_review"}>
                {t(todo.status === "open" ? project ? "自己推进" : "开始" : "提交验收")}
              </button>
              {canFinish && todo.status === "in_progress" ? (
                <button type="submit" form={formId} value="done" className="ghost-button" disabled={disabled}>{t("标记完成")}</button>
              ) : null}
            </div>
          ) : null}
          {!archived && todo.status === "done" ? (
            <button className="ghost-button" type="button" disabled={disabled} onClick={() => {
              if (window.confirm(t("重开 Todo 并清除当前结果？"))) mutate("space.todoUpdate", { ...scope, status: "open" });
            }}>{t("重开 Todo")}</button>
          ) : null}
        </div>
      </header>
      {children}
      {running && latestRun ? <div className="space-actions"><p className="settings-row-meta" role="status">
        {latestRun.awaitingStart ? t("等待 {0} 确认开工", workerOwner)
          : latestRun.status === "queued" ? t(currentAgent?.online ? "等待 {0} 接单" : "等待 {0} 的设备上线", workerOwner)
          : t("由 {0} 执行，等待确认回传", currentAgent?.name ?? workerOwner)}
      </p>
        {project && !archived && (latestRun.status === "queued" || latestRun.awaitingStart) ? (
          <button type="button" className="ghost-button" disabled={disabled} onClick={() => {
            if (window.confirm(t("撤回派工并将 Todo 放回待开始？"))) {
              mutate("space.todoUpdate", { ...scope, status: "open" });
            }
          }}>{t("撤回派工")}</button>
        ) : null}
      </div> : null}
      {!running && latestRun?.status === "failed" && editable ? (
        <p className="settings-row-meta">
          {t(todo.status === "in_progress" ? "可查看执行记录、重新派工，或继续手动推进。" : "可查看执行记录、重新派工，或自己推进。")}
        </p>
      ) : null}
      {manual && (!archived && !running || hasDraft) ? (
        <fieldset disabled={disabled || archived || running}>
          <form id={formId} className="space-fields" onChange={onDraft} onSubmit={(event) => {
            const fields = todoFields(event, description, doneWhen);
            const action = (event.nativeEvent as SubmitEvent).submitter?.getAttribute("value");
            const status = action === "in_progress" || action === "in_review" || (action === "done" && canFinish) ? action : undefined;
            if (!validateTodoTitle(event) || inactiveAssignee) return;
            if ((status === "in_review" || status === "done") && !fields.doneWhen) {
              setCriteriaMissing(true);
              doneWhenRef.current?.focus();
              return;
            }
            setCriteriaMissing(false);
            mutate("space.todoUpdate", {
              ...scope, ...fields, status,
              assigneeId: assigneeId === (todo.assigneeId ?? "") ? undefined : assigneeId || null,
              result: status === "in_review" || status === "done" ? result.trim() || undefined : undefined,
            });
          }}>
            <label>{t("负责人")}
              <select name="assignee" value={assigneeId} onChange={(event) => setAssigneeId(event.target.value)}>
                <option value="">{t("未指派")}</option>
                {space.members.filter((member) => member.active || member.id === assigneeId).map((member) => (
                  <option key={member.id} value={member.id} disabled={!member.active}>
                    {member.name}{!member.active ? ` · ${t("已撤销")}` : ""}
                  </option>
                ))}
              </select>
            </label>
            {inactiveAssignee ? <p className="todo-inline-error" role="alert">{t("所选成员已撤销，请重新选择负责人。")}</p> : null}
            {activeMembers.length === 1 && space.role === "owner" ? (
              <button type="button" className="ghost-button" onClick={() => onManage("members")}>{t("邀请成员")}</button>
            ) : null}
            <TodoFields todo={todo} description={description} doneWhen={doneWhen}
              disabled={disabled || archived || running}
              onDescriptionChange={setDescription} onDoneWhenChange={setDoneWhen}
              onDraft={onDraft} doneWhenRef={doneWhenRef} />
            {criteriaMissing ? <p className="todo-inline-error" role="alert">{t("请先填写完成标准")}</p> : null}
            {todo.status === "in_progress" ? (
              <div className="space-field">
                <label htmlFor={`${formId}-result`}>{t("执行结果")}</label>
                <MarkdownField id={`${formId}-result`} className="textarea" rows={2} aria-label={t("执行结果")}
                  value={result} disabled={disabled || archived || running}
                  onChange={(value) => { setResult(value); onDraft(); }} />
              </div>
            ) : null}
          </form>
        </fieldset>
      ) : (
        <dl className="space-summary">
          <dt>{t("描述")}</dt>
          <dd className="space-markdown">{todo.description ? <Markdown text={todo.description} /> : null}</dd>
          <dt>{t("完成标准")}</dt>
          <dd className="space-markdown">{todo.doneWhen ? <Markdown text={todo.doneWhen} /> : null}</dd>
        </dl>
      )}
      {todo.result ? <SpaceNote label="执行结果" value={todo.result} /> : null}
      {todo.review?.feedback ? <SpaceNote label="验收意见" value={todo.review.feedback} /> : null}
      {todo.status === "in_review" && !canReview ? <p role="status">
        {assigneeReviews ? assignee?.active ? t("等待 {0} 验收", assignee.name) : t("请选择有效负责人验收。")
          : t(contributorActive ? "等待其他成员验收" : "提交者的成员权限已失效。此结果无法通过双人验收。")}
      </p> : null}
      {missingReviewer && !archived ? (
        <form className="space-actions" onSubmit={(event) => {
          event.preventDefault();
          const assigneeId = new FormData(event.currentTarget).get("reviewer");
          if (assigneeId) mutate("space.todoUpdate", { ...scope, assigneeId });
        }}>
          {space.role === "owner" ? (
            <select name="reviewer" aria-label={t("负责人")} defaultValue={space.actorId} disabled={disabled}>
              {activeMembers.map((member) => <option key={member.id} value={member.id}>{member.name}</option>)}
            </select>
          ) : <input type="hidden" name="reviewer" value={space.actorId} />}
          <button type="submit" className="ghost-button" disabled={disabled}>
            {t(space.role === "owner" ? "设置负责人" : "领取负责人")}
          </button>
        </form>
      ) : null}
      {todo.status === "in_review" && (canReview && !archived || hasDraft) ? (
        <fieldset className="space-fields" disabled={disabled || !canReview || archived}>
          <h3>{t("待验收")}</h3>
          <div className="space-field">
            <label htmlFor={`${formId}-feedback`}>{t("验收意见")}</label>
            <MarkdownField id={`${formId}-feedback`} className="textarea" rows={2} aria-label={t("验收意见")}
              value={feedback} disabled={disabled || !canReview || archived}
              onChange={(value) => { setFeedback(value); onDraft(); }} />
          </div>
          <div className="space-actions">
            <button className="primary primary-button" onClick={() => review("approve")}>{t("验收并完成")}</button>
            <button className="ghost-button" disabled={!feedback.trim()} onClick={() => review("changes")}>{t("要求修改")}</button>
          </div>
        </fieldset>
      ) : null}
      {editable && !running ? (
        <fieldset className="space-fields space-dispatch" disabled={disabled}>
          <h3>{t("指派给 Agent")}</h3>
          {activeAgents.length && (project || space.groups.length) ? (
            <div className="space-actions">
              {!project ? <select aria-label={t("小组")} value={group?.id ?? ""} onChange={(event) => {
                setGroupId(event.target.value);
                setAgentId("");
              }}>
                <option value="" disabled>{t("选择小组")}</option>
                {space.groups.map((entry) => <option key={entry.id} value={entry.id}>{entry.name}</option>)}
              </select> : null}
              {candidates.length ? (
                <>
                  <select aria-label={t("Agent")} value={selectedAgent?.id ?? ""} onChange={(event) => setAgentId(event.target.value)}>
                    <option value="" disabled>{t("选择 Agent")}</option>
                    {candidates.map((agent) => <option key={agent.id} value={agent.id}>{project
                      ? [agent.name, space.members.find((member) => member.id === agent.memberId)?.name,
                        t(runtimeLabel[agent.runtime]), t(agent.online ? "在线" : "离线")].filter(Boolean).join(" · ")
                      : `${agent.name} · ${t(agent.online ? "在线" : "离线")}`}</option>)}
                  </select>
                  <button type="button" className="primary-button" disabled={!selectedAgent?.online || hasDraft || !todo.doneWhen.trim()}
                    onClick={() => mutate("space.todoDispatch", { ...scope, groupId: group?.id, agentId: selectedAgent?.id })}>
                    {t("指派执行")}
                  </button>
                </>
              ) : null}
            </div>
          ) : null}
          {selectedAgent && !selectedAgent.online && onlineAgents.length ? <p className="settings-row-meta">
            {t("可等待此 Agent 上线，或选择其他在线 Agent。")}
          </p> : null}
          {!todo.doneWhen.trim() ? <p className="settings-row-meta">{t("保存完成标准后可指派执行。")}</p> : null}
          {dispatchHelp ? (
            <div className="space-actions">
              <span className="settings-row-meta">{t(dispatchHelp)}</span>
              <button type="button" className="ghost-button" onClick={() => onManage(manageDispatch)}>
                {t(project ? "执行成员" : manageDispatch === "agents" ? activeAgents.length ? "查看团队 Agent" : "接入 Agent" : "管理小组")}
              </button>
            </div>
          ) : hasDraft && selectedAgent ? <p className="settings-row-meta">{t("保存 Todo 修改后可指派执行。")}</p> : null}
        </fieldset>
      ) : null}
    </div>
  );
}

function SpaceNote({ label, value }: { label: string; value: string }) {
  return <section><h3>{t(label)}</h3><div className="space-text space-markdown">{value ? <Markdown text={value} /> : null}</div></section>;
}


function SpaceTodoFollowups({ todo, entries, agents, readOnly, disabled, mutate }: {
  todo: SpaceTodo;
  entries: unknown[];
  agents: SpaceSnapshot["agents"];
  readOnly: boolean;
  disabled: boolean;
  mutate: Mutation;
}) {
  const [agentId, setAgentId] = useState("");
  const [formError, setFormError] = useState(false);
  const candidates = agents.filter((agent) => agent.active);
  const selected = agentId || (candidates.length === 1 ? candidates[0].id : "");
  const recent = entries.flatMap((entry) => {
    if (!entry || typeof entry !== "object" ||
      !("todoId" in entry) || entry.todoId !== todo.id ||
      !("id" in entry) || typeof entry.id !== "string" ||
      !("agentId" in entry) || typeof entry.agentId !== "string" ||
      !("at" in entry) || typeof entry.at !== "string" ||
      !("note" in entry) || typeof entry.note !== "string" ||
      !("status" in entry) || typeof entry.status !== "string" || !Object.hasOwn(followupStages, entry.status)) return [];
    return [{
      id: entry.id, agentId: entry.agentId, at: entry.at, note: entry.note,
      status: entry.status as keyof typeof followupStages,
      problem: "problem" in entry && typeof entry.problem === "string" ? entry.problem : undefined,
      runId: "runId" in entry && typeof entry.runId === "string" ? entry.runId : undefined,
    }];
  }).reverse().slice(0, 5);
  const scope = { todoId: todo.id, version: todo.version };
  const pending = recent.find((plan) => plan.status === "scheduled" || plan.status === "waiting");
  const canSchedule = !readOnly && todo.status !== "done" && Boolean(todo.doneWhen.trim()) && candidates.length > 0;

  return (
    <details className="space-followups">
      <summary>{t("定时跟进")}{recent[0] ? ` · ${t(followupStages[recent[0].status])}` : ""}</summary>
      <div className="space-fields">
        {recent.map((plan) => (
          <div className="space-fields" key={plan.id}>
            <SpaceRow title={plan.note} meta={[
              dateTime(plan.at), agents.find((agent) => agent.id === plan.agentId)?.name ?? t("Agent"),
              t(followupStages[plan.status]),
            ].join(" · ")}>
              {!readOnly && plan.id === pending?.id ? (
                <button type="button" className="ghost-button" disabled={disabled}
                  onClick={() => mutate("space.todoCancelFollowup", scope)}>{t("取消跟进")}</button>
              ) : plan.runId ? <button type="button" className="ghost-button"
                onClick={() => document.getElementById(`space-run-${plan.runId}`)?.scrollIntoView({ block: "nearest" })}>
                {t("查看执行记录")}
              </button> : null}
            </SpaceRow>
            {plan.problem ? <p className="settings-row-meta">{t(plan.problem)}</p> : null}
          </div>
        ))}
        {canSchedule ? (
          <fieldset className="space-fields" disabled={disabled}>
            <form className="space-fields" onSubmit={(event) => {
              event.preventDefault();
              const form = event.currentTarget;
              const fields = new FormData(form);
              const at = new Date(String(fields.get("at") ?? ""));
              const note = String(fields.get("note") ?? "").trim();
              const now = Date.now();
              if (!(at.getTime() > now && at.getTime() <= now + 30 * 24 * 60 * 60 * 1000)) {
                setFormError(true);
                return;
              }
              if (!candidates.some((agent) => agent.id === selected) || !note) return;
              mutate("space.todoScheduleFollowup", { ...scope, agentId: selected, at: at.toISOString(), note }, () => {
                form.reset();
                setAgentId("");
                setFormError(false);
              });
            }}>
              <label>{t("Agent")}
                <select value={candidates.some((agent) => agent.id === selected) ? selected : ""} required
                  onChange={(event) => setAgentId(event.target.value)}>
                  <option value="" disabled>{t("选择 Agent")}</option>
                  {candidates.map((agent) => (
                    <option key={agent.id} value={agent.id}>{agent.name} · {t(agent.online ? "在线" : "离线")}</option>
                  ))}
                </select>
              </label>
              <label>{t("跟进时间")}<input type="datetime-local" name="at" required onChange={() => setFormError(false)} /></label>
              <label>{t("跟进说明")}<textarea name="note" rows={2} maxLength={4000} required /></label>
              {formError ? <p className="todo-inline-error" role="alert">{t("跟进时间须在未来 30 天内")}</p> : null}
              <button type="submit" className="ghost-button">{t(pending ? "更新跟进" : "添加定时跟进")}</button>
            </form>
          </fieldset>
        ) : !readOnly && todo.status !== "done" ? <p className="settings-row-meta">
          {t(candidates.length ? "请填写完成标准后再安排跟进" : "添加此项目的 Agent 后可安排跟进。")}
        </p> : null}
      </div>
    </details>
  );
}
