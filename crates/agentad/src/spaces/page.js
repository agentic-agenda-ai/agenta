"use strict";

const copy = {
  project: ["项目", "Project"],
  archived: ["已归档", "Archived"],
  "project-history": ["已归档项目", "Archived projects"],
  "archived-draft": ["项目已归档。当前草稿仍可复制，恢复项目后才能保存。", "This project is archived. You can copy your draft or save it once the project is restored."],
  "parent-todo": ["上级 Todo", "Parent todo"],
  "new-child": ["新建子 Todo", "New child todo"],
  children: ["子 Todo", "Child todos"],
  "member-invite": ["邀请成员", "Invite member"],
  "member-name": ["成员显示名", "Member name"],
  "copy-member-invite": ["邀请并复制链接", "Create and copy invite"],
  "member-copied": ["成员邀请已复制。", "Member invite copied."],
  "discard-draft": ["放弃当前 Todo 草稿？", "Discard the current todo draft?"],
  "self-start": ["自己推进", "Start manually"],
  finish: ["标记完成", "Mark complete"],
  "choose-project-agent": ["选择 Agent", "Select an Agent"],
  "wait-agent": ["可等待此 Agent 上线，或选择其他在线 Agent。", "Wait for this Agent to come online or select another online Agent."],
  withdraw: ["撤回派工", "Withdraw assignment"],
  "confirm-withdraw": ["撤回派工并将 Todo 放回待开始？", "Withdraw the assignment and return the todo to To do?"],
  "claim-review": ["领取负责人", "Take ownership"],
  "assign-review": ["设置负责人", "Set assignee"],
  "no-agent": ["可先自己推进，或从 Agenta 添加此项目的 Agent。", "Start manually or add an Agent to this project from Agenta."],
  "offline-agents": ["项目 Agent 当前离线。可等待设备上线，或自己推进。", "Project Agents are offline. Wait for a device or continue manually."],
  "waiting-assignee": ["等待负责人验收", "Waiting for the assignee to review"],
  "missing-assignee": ["请选择有效负责人验收。", "Choose an active assignee to review this result."],
  "retry-run": ["可重新派工或自己推进。", "Dispatch again or continue manually."],
  space: ["协作空间", "Collaboration spaces"],
  "join-note": ["接受邀请即加入整个协作空间，可在此浏览器查看所有项目并推进 Todo。", "Accept the invitation to join the entire space, view all its projects, and update todos in this browser."],
  "replace-identity": ["接受邀请会替换当前浏览器在此空间的成员身份。", "Accepting this invitation replaces the current member identity for this space in this browser."],
  "keep-identity": ["保留当前身份", "Keep current identity"],
  "invalid-invite": ["此邀请已失效或已使用。请向空间所有者获取新邀请。", "This invitation has expired or already been used. Ask the space owner for a new invitation."],
  join: ["接受邀请", "Accept invitation"],
  refresh: ["刷新", "Refresh"],
  all: ["Todo", "Todos"],
  views: ["Todo 筛选", "Todo views"],
  "back-to-list": ["返回 Todo 列表", "Back to todos"],
  "all-view": ["全部", "All"],
  mine: ["我的", "Mine"],
  "review-view": ["待验收", "Review"],
  "can-review": ["可验收", "Can review"],
  "waiting-review": ["等他人验收", "Waiting for review"],
  "empty-mine": ["还没有指派给你的 Todo", "No todos assigned to you"],
  "empty-review": ["没有待验收的 Todo", "No todos in review"],
  me: ["我", "Me"],
  online: ["在线", "Online"],
  offline: ["离线", "Offline"],
  "inactive-member": ["已撤销", "Revoked"],
  "submitted-by": ["提交者", "Submitted by"],
  "new-version": ["此 Todo 有更新，已保留当前内容。", "This todo has changed. Your current edits are still here."],
  "load-version": ["放弃草稿并加载新版", "Discard draft and load latest"],
  new: ["新建 Todo", "New todo"],
  empty: ["还没有 Todo", "No todos yet"],
  title: ["标题", "Title"],
  description: ["描述", "Description"],
  criteria: ["完成标准", "Acceptance criteria"],
  assignee: ["负责人", "Assignee"],
  unassigned: ["未指派", "Unassigned"],
  result: ["执行结果", "Result"],
  feedback: ["验收意见", "Review feedback"],
  save: ["保存", "Save"],
  create: ["创建 Todo", "Create todo"],
  cancel: ["取消", "Cancel"],
  start: ["开始", "Start"],
  "submit-review": ["提交验收", "Submit for review"],
  approve: ["验收并完成", "Accept and complete"],
  changes: ["要求修改", "Request changes"],
  owner: ["空间所有者", "Space owner"],
  member: ["成员", "Member"],
  open: ["待开始", "To do"],
  in_progress: ["进行中", "In progress"],
  in_review: ["待验收", "In review"],
  done: ["已完成", "Done"],
  "dispatch-heading": ["指派给 Agent", "Assign to Agent"],
  group: ["小组", "Group"],
  "choose-group": ["选择小组", "Select group"],
  "choose-agent": ["选择在线 Agent", "Select online Agent"],
  dispatch: ["指派执行", "Dispatch"],
  queued: ["排队中", "Queued"],
  awaiting_start: ["待接单", "Awaiting acceptance"],
  running: ["运行中", "Running"],
  failed: ["执行失败", "Failed"],
  "agent-invite": ["复制 Agent 接入邀请", "Copy Agent connection invite"],
  "agent-recopy": ["再次复制邀请", "Copy invite again"],
  copied: ["链接已复制。在自己的 Agenta 设置中打开 Agent 库，选择本机 Agent 并粘贴链接。", "Link copied. In your Agenta settings, open the Agent library, select your local Agent and paste the link."],
  clipboard: ["复制失败。请允许剪贴板访问后再次复制。", "Could not copy. Allow clipboard access and copy the invitation again."],
  denied: ["邀请或访问凭证已失效。请向空间所有者获取新邀请。", "The invitation or access credential is invalid. Ask the space owner for a new invitation."],
  forbidden: ["此操作不允许。", "This action is not allowed."],
  conflict: ["空间状态已更新。请刷新后重试。", "The space has changed. Refresh and try again."],
  "own-submission": ["等待其他成员验收", "Waiting for another member to review"],
  "inactive-submitter": ["提交者的访问权限已撤销，此结果无法验收。", "This result cannot be reviewed because the submitter’s access was revoked."],
  missing_title: ["请输入 Todo 标题。", "Enter a todo title."],
  missing_criteria: ["请填写完成标准后再提交验收。", "Add acceptance criteria before submitting for review."],
  missing_feedback: ["请填写修改意见。", "Enter feedback before requesting changes."],
  "save-before-dispatch": ["请先保存 Todo 或清除未提交的执行结果。", "Save your todo edits or clear the unsubmitted result before dispatching."],
  "criteria-before-dispatch": ["请先填写并保存完成标准。", "Add and save acceptance criteria before dispatching."],
  "project-archived": ["项目已归档，无法执行此操作。", "This project is archived and cannot be changed."],
  "invalid-assignee": ["负责人已失去空间访问权限。请选择有效成员。", "The assignee lost access to this space. Choose an active member."],
  rejected: ["此操作未被接受。请检查 Todo 状态与成员权限。", "The Hub rejected this action. Check the todo status and member permissions."],
  "saved-refresh": ["更改已保存。请刷新以查看最新状态。", "Changes were saved. Refresh to see the latest state."],
  unavailable: ["操作未能完成。请刷新后重试。", "The request could not complete. Refresh and try again."],
  storage: ["请允许此站点保存数据后再接受邀请。", "Allow this site to store data before accepting the invitation."],
};

const byId = (id) => document.getElementById(id);
function textFor(element, text) {
  if (element.textContent !== text) element.textContent = text;
}
const setText = (id, text) => textFor(byId(id), text);
function show(id, visible) {
  const element = byId(id);
  if (element.hidden === visible) element.hidden = !visible;
}
function disable(id, disabled) {
  const element = byId(id);
  if (element.disabled !== disabled) element.disabled = disabled;
}
function setAttribute(element, name, value) {
  if (element.getAttribute(name) !== value) element.setAttribute(name, value);
}
const fingerprint = (value) => JSON.stringify(value);
const route = location.pathname;
const spaceRoute = /^\/spaces\/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(route);
const projectHint = new URLSearchParams(location.search).get("project");
const storageKey = "agenta:space:member:" + route;
let invite = spaceRoute ? location.hash.slice(1) : "";
if (location.hash || location.search) history.replaceState(null, "", route);
let credential;
if (spaceRoute) {
  try { credential = localStorage.getItem(storageKey) || undefined; } catch { /* handled before joining */ }
}
let language = navigator.language.startsWith("zh") ? 0 : 1;
const message = (key) => copy[key]?.[language] ?? "";
let space;
let spaceFingerprint;
let detailSpace;
let projectId;
let showHistory = false;
let parentId;
const selections = new Map();
let memberInvite;
let invitingMember = false;
let view = "all";
let syncTimer;
let syncRequest;
let syncDelay = 4000;
let accessGeneration = 0;
const rows = new Map();
let selectedId;
let creating = false;
let createTrigger;
let formVersion;
let agentInvite;
let groupId = "";
let agentId = "";
let error;
let notice;
let busy = false;
let stale = false;
let resultDraft;
const form = byId("todo-form");
const field = (name) => form.elements.namedItem(name);

function projectFor(snapshot, id = projectId) {
  return snapshot?.projects?.find((project) => project.id === id)
    ?? snapshot?.projects?.find((project) => project.id === snapshot.defaultProjectId)
    ?? snapshot?.projects?.[0];
}

function projectTodos(snapshot) {
  const project = projectFor(snapshot);
  return snapshot.todos.filter((todo) => !project || (todo.projectId ?? snapshot.defaultProjectId ?? project.id) === project.id);
}

function selectedTodo(snapshot = detailSpace) {
  return creating || !snapshot ? undefined : projectTodos(snapshot).find((todo) => todo.id === selectedId);
}

function initialTodo(snapshot) {
  const todos = projectTodos(snapshot);
  return selections.get(projectId) ?? (todos.find((todo) => canReview(todo, snapshot)) ??
    todos.find((todo) => todo.assigneeId === snapshot.actorId) ?? todos[0])?.id;
}

function contributor(todo, snapshot) {
  const id = snapshot.agents.find((agent) => agent.id === todo?.submittedBy)?.memberId ?? todo?.submittedBy;
  return snapshot.members.find((member) => member.id === id);
}

function memberName(member) {
  return member ? member.active ? member.name : `${member.name} · ${message("inactive-member")}` : message("unassigned");
}

function canReview(todo, snapshot) {
  const member = contributor(todo, snapshot);
  if (todo?.status !== "in_review") return false;
  const policy = todo.submittedReviewPolicy ?? "two_person";
  if (policy === "assignee") {
    return todo.assigneeId === snapshot.actorId && snapshot.members.some((entry) => entry.id === snapshot.actorId && entry.active);
  }
  return Boolean(member?.active && member.id !== snapshot.actorId);
}

function rowStatus(todo) {
  const run = space.runs.find((run) => run.todoId === todo.id && ["queued", "running"].includes(run.status) &&
    (!projectFor(space) || run.todoVersion === todo.version));
  if (run) return runStatus(run);
  if (todo.status === "in_review") {
    return message(canReview(todo, space) ? "can-review" : "waiting-review");
  }
  return message(todo.status);
}

function runStatus(run) {
  return message(run.awaitingStart ? "awaiting_start" : run.status);
}

function renderList() {
  const scopedTodos = projectTodos(space);
  const review = scopedTodos.filter((todo) => todo.status === "in_review");
  setText("review-view", `${message("review-view")} ${review.length}`);
  for (const button of byId("views").querySelectorAll("button")) {
    setAttribute(button, "aria-pressed", String(button.dataset.view === view));
  }
  const todos = view === "review"
    ? [...review.filter((todo) => canReview(todo, space)), ...review.filter((todo) => !canReview(todo, space))]
    : scopedTodos.filter((todo) => view === "all" || todo.assigneeId === space.actorId);
  show("empty", !todos.length);
  setText("empty", message({ all: "empty", mine: "empty-mine", review: "empty-review" }[view]));
  const list = byId("todos");
  // A completed review may leave this view while its row still has keyboard focus.
  const focusedRow = Array.from(rows).find(([, item]) => item.contains(document.activeElement));
  if (focusedRow && !todos.some((todo) => todo.id === focusedRow[0])) {
    const todo = scopedTodos.find((entry) => entry.id === focusedRow[0]);
    if (todo) todos.push(todo);
  }
  const visible = new Set(todos.map((todo) => todo.id));
  for (const [id, item] of rows) {
    if (visible.has(id)) continue;
    item.remove();
    rows.delete(id);
  }
  let position = list.firstElementChild;
  for (const todo of todos) {
    let item = rows.get(todo.id);
    if (!item) {
      item = document.createElement("li");
      const button = document.createElement("button");
      button.type = "button";
      button.onclick = () => {
        selectTodo(todo.id);
      };
      for (const className of ["row-title", "row-owner", "chip"]) {
        const span = document.createElement("span");
        span.className = className;
        button.append(span);
      }
      item.append(button);
      rows.set(todo.id, item);
    }
    const button = item.firstElementChild;
    const [title, owner, status] = button.children;
    textFor(title, todo.title);
    textFor(owner, todo.assigneeId === space.actorId ? message("me") :
      memberName(space.members.find((member) => member.id === todo.assigneeId)));
    textFor(status, rowStatus(todo));
    if (status.dataset.status !== todo.status) status.dataset.status = todo.status;
    const current = todo.id === selectedId && !creating;
    if (current && !button.hasAttribute("aria-current")) button.setAttribute("aria-current", "true");
    if (!current && button.hasAttribute("aria-current")) button.removeAttribute("aria-current");
    if (button.disabled !== busy) button.disabled = busy;
    if (item !== position) {
      if (item.parentNode === list && typeof list.moveBefore === "function") list.moveBefore(item, position);
      else list.insertBefore(item, position);
    }
    position = item.nextElementSibling;
  }
}

function selectTodo(id, nextView = view) {
  if (busy) return;
  if (creating || selectedId !== id) {
    if (!discardDraft()) return;
    resetDetail();
    creating = false;
    parentId = undefined;
    selectedId = id;
    detailSpace = space;
  }
  view = nextView;
  render();
  byId("todo-title").focus();
}

function renderTodoLinks(todo, project) {
  const scoped = projectTodos(detailSpace);
  const parent = scoped.find((entry) => entry.id === (creating ? parentId : todo?.parentId));
  const children = todo ? scoped.filter((entry) => entry.parentId === todo.id) : [];
  const showNew = !!project && !project.archived && !creating;
  const showParent = Boolean(parent && !creating);
  show("todo-links", !!project && (showNew || !!parent || children.length > 0));
  show("parent-todo", !!parent);
  show("new-child", showNew);
  show("child-todos", children.length > 0);
  disable("parent-todo", busy || !showParent);
  disable("new-child", busy);
  setText("parent-todo", parent ? `${message("parent-todo")} · ${parent.title}` : "");
  byId("parent-todo").onclick = () => { if (showParent) selectTodo(parent.id); };
  setAttribute(byId("child-todos"), "aria-label", message("children"));
  const childList = byId("child-todos");
  const childRows = children.map((child) => [child.id, child.title]);
  if (fingerprint(childRows) !== fingerprint(Array.from(childList.children, (item) => [item.dataset.id, item.textContent]))) {
    childList.replaceChildren(...children.map((child) => {
      const item = document.createElement("li");
      item.dataset.id = child.id;
      const button = document.createElement("button");
      button.type = "button";
      button.className = "quiet";
      button.textContent = child.title;
      button.onclick = () => selectTodo(child.id, "all");
      item.append(button);
      return item;
    }));
  }
}

function render() {
  const lang = language === 0 ? "zh-CN" : "en";
  if (document.documentElement.lang !== lang) document.documentElement.lang = lang;
  document.title = `${space?.name ?? message("space")} · Agenta`;
  for (const element of document.querySelectorAll("[data-text]")) {
    textFor(element, message(element.dataset.text));
  }
  setAttribute(byId("views"), "aria-label", message("views"));
  setText("language", language === 0 ? "English" : "简体中文");
  setText("title", space?.name ?? message("space"));
  setText("error", message(error));
  setText("notice", message(notice));
  show("error", !!error);
  show("notice", !!notice);
  show("invitation", !!invite);
  show("replace-identity", !!credential);
  show("keep-identity", !!credential);
  show("retry", !space && !!credential && !invite);
  show("board", !!space);
  show("agent-recopy", !!agentInvite);
  for (const id of ["join", "keep-identity", "retry", "refresh", "agent-recopy", "new", "agent-invite"]) disable(id, busy);
  if (!space) {
    byId("todos").replaceChildren();
    rows.clear();
    for (const id of ["identity", "my-agents", "submitted-by", "todo-status"]) setText(id, "");
    resetDetail();
    show("detail", false);
    return;
  }

  const project = projectFor(space);
  const archived = project?.archived === true;
  setText("title", project ? `${space.name} / ${project.name}${archived ? ` · ${message("archived")}` : ""}` : space.name);
  show("project-field", !!project);
  const projects = space.projects ?? [];
  const choices = projects.filter((entry) => !entry.archived || showHistory || archived)
    .map((entry) => ({ id: entry.id, name: entry.archived ? `${entry.name} · ${message("archived")}` : entry.name }));
  renderOptions(byId("project"), "project", choices, project?.id, false);
  disable("project", busy);
  show("project-history", !archived && projects.some((entry) => entry.archived));
  setAttribute(byId("project-history"), "aria-pressed", String(showHistory));
  show("agent-invite", !archived);
  show("agent-recopy", !archived && !!agentInvite);
  show("new", !archived);
  show("member-invite-toggle", space.role === "owner");
  show("member-invite-form", space.role === "owner" && invitingMember);
  show("member-recopy", space.role === "owner" && !!memberInvite);
  for (const id of ["member-invite-toggle", "invite-member", "member-recopy"]) disable(id, busy);
  setText("member-invite-scope", language === 0
    ? `加入「${space.name}」后可查看空间内的所有项目。`
    : `Members can access all projects in ${space.name}.`);
  const actor = space.members.find((member) => member.id === space.actorId);
  setText("identity", actor ? `${actor.name} · ${message(space.role)}` : message(space.role));
  const myAgents = space.agents.filter((agent) => agent.active &&
    (project ? project.agentIds.includes(agent.id) : agent.memberId === space.actorId));
  setText("my-agents", myAgents.map((agent) => {
    const owner = space.members.find((member) => member.id === agent.memberId);
    return [agent.name, project ? owner?.name : undefined, message(agent.online ? "online" : "offline")].filter(Boolean).join(" · ");
  }).join(" / "));
  show("my-agents", myAgents.length > 0);
  renderList();

  const todo = selectedTodo();
  show("detail", creating || !!todo);
  if (!creating && !todo) {
    resetDetail();
    return;
  }

  const pending = detailSpace !== space;
  const archivedDraft = archived && formVersion !== undefined && hasDraft(todo);
  const locked = busy || stale || pending || archived;
  show("version-notice", pending || archivedDraft);
  setText("version-message", message(archivedDraft ? "archived-draft" : "new-version"));
  show("load-version", pending || archivedDraft);
  disable("load-version", busy);
  setText("todo-title", creating ? message(parentId ? "new-child" : "new") : todo.title);
  renderTodoLinks(todo, project);
  setText("todo-status", message(todo?.status));
  show("todo-status", !!todo);
  if (todo) setAttribute(byId("todo-status"), "data-status", todo.status);
  const editable = creating || ((!archived || archivedDraft) && (todo.status === "open" || todo.status === "in_progress"));
  const runs = space.runs.filter((run) => run.todoId === todo?.id);
  const activeRun = runs.find((run) => ["queued", "running"].includes(run.status) && (!project || run.todoVersion === todo?.version));
  const running = !!activeRun;
  show("withdraw", Boolean(project && !archived && (activeRun?.status === "queued" || activeRun?.awaitingStart)));
  disable("withdraw", locked);
  disable("todo-fields", busy || (running && !pending));
  disable("dispatch-fields", busy || (running && !pending));
  disable("review-fields", busy);
  for (const id of ["save", "start", "submit-review", "finish", "approve", "changes", "send"]) {
    setAttribute(byId(id), "aria-disabled", String(locked));
  }
  for (const name of ["title", "description", "doneWhen", "result"]) field(name).readOnly = archived;
  byId("feedback").readOnly = archived;
  field("assignee").disabled = archived;
  show("todo-form", editable);
  show("dispatch", !creating && editable && !running && Boolean(project || detailSpace.groups.length));
  const runLabels = runs.map((run) => {
    const agent = space.agents.find((entry) => entry.id === run.agentId);
    const owner = space.members.find((member) => member.id === agent?.memberId);
    const next = run.status === "failed" ? message("retry-run") : run.awaitingStart || run.status === "queued"
      ? (language === 0 ? `等待 ${owner?.name ?? agent?.name ?? "Agent"}${agent?.online ? " 确认开工" : " 的设备上线"}`
        : `Waiting for ${owner?.name ?? agent?.name ?? "Agent"}${agent?.online ? " to start" : "’s device"}`)
      : run.status === "running" ? (language === 0 ? "等待确认回传" : "Waiting for result confirmation") : "";
    return [agent?.name ?? "Agent", runStatus(run), next, run.result].filter(Boolean).join(" · ");
  });
  const runList = byId("runs");
  if (fingerprint(runLabels) !== fingerprint(Array.from(runList.children, (item) => item.textContent))) {
    runList.replaceChildren(...runLabels.map((label) => {
      const item = document.createElement("li");
      item.textContent = label;
      return item;
    }));
  }
  show("todo-summary", !editable);
  show("assignee-field", !creating);
  show("cancel", creating);
  show("start", todo?.status === "open");
  setText("start", message(project ? "self-start" : "start"));

  show("submit-review", todo?.status === "in_progress");
  show("submission-result", todo?.status === "in_progress");
  setText("save", message(creating ? "create" : "save"));
  setText("description", todo?.description || "—");
  setText("criteria", todo?.doneWhen || "—");
  setText("assignee", memberName(detailSpace.members.find((member) => member.id === todo?.assigneeId)));
  const submitter = detailSpace.agents.find((agent) => agent.id === todo?.submittedBy) ??
    detailSpace.members.find((member) => member.id === todo?.submittedBy);
  setText("submitted-by", submitter ? `${message("submitted-by")} · ${submitter.name}` : "");
  show("submitted-by", !!submitter);
  const reviewPolicy = todo?.submittedReviewPolicy ?? "two_person";
  const reviewer = detailSpace.members.find((member) => member.id === todo?.assigneeId && member.active);
  setText("own-submission", reviewPolicy === "assignee"
    ? reviewer ? `${message("waiting-assignee")} · ${reviewer.name}` : message("missing-assignee")
    : message(contributor(todo, detailSpace)?.active ? "own-submission" : "inactive-submitter"));
  show("own-submission", todo?.status === "in_review" && !canReview(todo, detailSpace));
  const missingReviewer = todo?.status === "in_review" && reviewPolicy === "assignee" && !reviewer;
  show("reviewer-recovery", missingReviewer && !archived);
  show("reviewer-picker", detailSpace.role === "owner");
  setAttribute(byId("reviewer-picker"), "aria-label", message("assignee"));
  if (missingReviewer) {
    const picker = byId("reviewer-picker");
    renderOptions(picker, "assignee", detailSpace.members.filter((member) => member.active),
      picker.value || detailSpace.actorId, false);
    disable("reviewer-picker", locked);
    disable("recover-reviewer", locked);
  }
  setText("recover-reviewer", message(detailSpace.role === "owner" ? "assign-review" : "claim-review"));
  show("review", (!archived || archivedDraft) && canReview(todo, detailSpace));
  show("evidence", Boolean(todo?.result || todo?.review?.feedback));
  show("result-area", Boolean(todo?.result));
  show("feedback-area", Boolean(todo?.review?.feedback));
  setText("result", todo?.result ?? "");
  setText("previous-feedback", todo?.review?.feedback ?? "");

  const version = todo ? `${todo.id}:${todo.version}` : "new";
  const chosen = formVersion === version ? field("assignee").value : todo?.assigneeId ?? "";
  renderOptions(field("assignee"), "unassigned", assignees(detailSpace, todo).map((member) =>
    ({ id: member.id, name: memberName(member) })), chosen);
  if (formVersion !== version) {
    formVersion = version;
    groupId = agentId = "";
    for (const name of ["title", "description", "doneWhen"]) field(name).value = todo?.[name] ?? "";
    byId("feedback").value = "";
    field("result").value = resultDraft?.id === todo?.id ? resultDraft?.text ?? "" : "";
    resultDraft = undefined;
  }
  show("finish", project?.reviewPolicy === "assignee" && todo?.status === "in_progress" && todo.assigneeId === space.actorId && chosen === space.actorId);
  renderAssignments();
}

function resetDetail() {
  resultDraft = undefined;
  form.reset();
  byId("feedback").value = "";
  formVersion = undefined;
  groupId = agentId = "";
  byId("runs").replaceChildren();
  for (const id of ["todo-title", "description", "criteria", "assignee", "result", "previous-feedback"]) setText(id, "");
}

function assignees(snapshot, todo) {
  return snapshot.members.filter((member) => member.active || member.id === todo?.assigneeId);
}

function availableAgents(snapshot = detailSpace) {
  const project = projectFor(snapshot);
  const group = snapshot.groups.find((entry) => entry.id === groupId);
  return snapshot.agents.filter((agent) => agent.active &&
    (project ? project.agentIds.includes(agent.id) : agent.online && group?.agentIds.includes(agent.id)));
}

function renderOptions(select, placeholder, entries, selected, withPlaceholder = true) {
  const options = entries.map((entry) => [entry.name, entry.id]);
  if (withPlaceholder) options.unshift([message(placeholder), ""]);
  const previous = Array.from(select.options, (option) => [option.text, option.value]);
  if (fingerprint(options) !== fingerprint(previous)) {
    select.replaceChildren(...options.map(([text, value]) => new Option(text, value)));
  }
  const value = options.some(([, id]) => id === selected) ? selected : "";
  if (select.value !== value) select.value = value;
}

function renderAssignments() {
  renderOptions(byId("dispatch-group"), "choose-group", detailSpace.groups, groupId);
  const project = projectFor(detailSpace);
  const agents = availableAgents();
  const online = agents.filter((agent) => agent.online);
  const selected = agents.find((agent) => agent.id === agentId) ?? (project && online.length === 1 ? online[0] : undefined);
  show("dispatch-group-field", !project);
  renderOptions(byId("dispatch-agent"), project ? "choose-project-agent" : "choose-agent",
    agents.map((agent) => ({
      id: agent.id,
      name: project ? [agent.name, detailSpace.members.find((member) => member.id === agent.memberId)?.name,
        message(agent.online ? "online" : "offline")].filter(Boolean).join(" · ") : agent.name,
    })), selected?.id);
  const todo = selectedTodo();
  const dirty = hasDraft(todo);
  const hasCriteria = Boolean(todo?.doneWhen.trim());
  disable("send", !selected?.online || !hasCriteria || dirty);
  const help = (project && (!agents.length ? "no-agent" : !online.length ? "offline-agents" :
    selected && !selected.online ? "wait-agent" : undefined)) ||
    (selected?.online && (dirty ? "save-before-dispatch" : !hasCriteria ? "criteria-before-dispatch" : undefined));
  setText("dispatch-help", message(help));
  show("dispatch-help", !!help);
}

byId("todos").addEventListener("focusout", () => {
  queueMicrotask(() => { if (space && view !== "all") renderList(); });
});

byId("views").onclick = (event) => {
  if (!event.target.dataset.view) return;
  view = event.target.dataset.view;
  renderList();
};

byId("dispatch-group").onchange = (event) => {
  groupId = event.currentTarget.value;
  agentId = "";
  renderAssignments();
};
byId("dispatch-agent").onchange = (event) => {
  agentId = event.currentTarget.value;
  renderAssignments();
};
byId("dispatch").onsubmit = (event) => {
  event.preventDefault();
  const todo = selectedTodo();
  const project = projectFor(detailSpace);
  const target = byId("dispatch-agent").value;
  if (!todo || stale || detailSpace !== space || project?.archived || hasDraft(todo) ||
    !availableAgents().some((agent) => agent.id === target && agent.online)) return;
  void run(async () => {
    if (!todo.doneWhen.trim()) throw new Error("missing_criteria");
    await rpc("space.todoDispatch", { todoId: todo.id, version: todo.version, groupId: project ? undefined : groupId, agentId: target });
    await afterWrite();
  });
};

async function request(endpoint, key, body, signal) {
  let response;
  try {
    response = await fetch(route + endpoint, {
      method: "POST", cache: "no-store", credentials: "omit", redirect: "error",
      headers: { Authorization: "Bearer " + key, "Content-Type": "application/json" },
      body: JSON.stringify(body ?? {}), signal,
    });
  } catch {
    throw new Error("unavailable");
  }
  if (response.status === 401) throw new Error("denied");
  if (response.status === 403) throw new Error(endpoint === "/join" ? "denied" : "forbidden");
  if (response.status === 409) {
    const payload = await response.json().catch(() => null);
    // The current Hub uses HTTP 409 for business-rule rejections as well as version conflicts.
    const code = new Map([
      ["Todo 版本冲突，请刷新后重试", "conflict"],
      ["项目已归档", "project-archived"],
      ["负责人须为此协作空间的有效成员", "invalid-assignee"],
      ["Agent 当前离线", "offline-agents"],
      ["仅空间所有者可执行此操作", "forbidden"],
    ]).get(payload?.error?.message);
    throw new Error(code ?? "rejected");
  }
  if (!response.ok) throw new Error("unavailable");
  return response.json();
}

const superseded = Symbol("space access changed");

async function rpc(method, params = {}, signal) {
  const generation = accessGeneration;
  try {
    const payload = await request("/rpc", credential, { method, params }, signal);
    if (generation !== accessGeneration) throw superseded;
    if (payload.error) {
      const code = payload.error.code;
      throw new Error(code === "conflict" || code === 409 ? "conflict" : "unavailable");
    }
    return payload.result;
  } catch (failure) {
    if (generation !== accessGeneration) throw superseded;
    throw failure;
  }
}

function hasDraft(todo) {
  return formVersion !== undefined && (creating || !!todo) && (["title", "description", "doneWhen"].some((name) => field(name).value !== (todo?.[name] ?? "")) ||
    (!creating && field("assignee").value !== (todo.assigneeId ?? "")) || field("result").value || byId("feedback").value);
}

function discardDraft() {
  return !hasDraft(selectedTodo()) || window.confirm(message("discard-draft"));
}

function protectsDraft(next, todo) {
  const active = document.activeElement;
  const assignee = field("assignee").value;
  const editing = byId("detail").contains(active) && active.matches("input, textarea, select, button");
  if (!editing && !hasDraft(todo) && !groupId && !agentId) return false;

  const latest = selectedTodo(next);
  if (latest?.version !== todo.version || canReview(latest, next) !== canReview(todo, detailSpace)) return true;
  if (assignee && !assignees(next, latest).some((member) => member.id === assignee)) return true;
  if (groupId && !next.groups.some((group) => group.id === groupId)) return true;
  if (agentId && !availableAgents(next).some((agent) => agent.id === agentId)) return true;
  if (active === field("assignee")) return fingerprint(assignees(next, latest)) !== fingerprint(assignees(detailSpace, todo));
  if (active === byId("dispatch-group")) return fingerprint(next.groups) !== fingerprint(detailSpace.groups);
  return active === byId("dispatch-agent") && fingerprint(availableAgents(next)) !== fingerprint(availableAgents());
}

function applySnapshot(next, replaceDetail = false, entryProject = projectHint) {
  const nextFingerprint = fingerprint(next);
  if (!space || next.actorId !== space.actorId) {
    resetDetail();
    creating = false;
    projectId = projectFor(next, entryProject)?.id;
    selectedId = initialTodo(next);
  }
  const todo = selectedTodo();
  const archived = projectFor(next)?.archived;
  if (archived) agentInvite = undefined;
  const wasStale = stale;
  const wasPending = detailSpace !== space;
  stale = false;
  if (replaceDetail || !todo || !protectsDraft(next, todo)) detailSpace = next;
  const changed = spaceFingerprint !== nextFingerprint || wasStale || replaceDetail ||
    (detailSpace !== next) !== wasPending;
  space = next;
  spaceFingerprint = nextFingerprint;
  return changed;
}

function stopSync() {
  clearTimeout(syncTimer);
  syncRequest?.abort();
  syncRequest = undefined;
}

function scheduleSync(delay = syncDelay) {
  clearTimeout(syncTimer);
  if (!credential || document.hidden || busy || syncRequest) return;
  syncTimer = setTimeout(sync, delay);
}

async function sync() {
  if (!credential || document.hidden || busy || syncRequest) return;
  const controller = new AbortController();
  syncRequest = controller;
  try {
    const next = await rpc("space.get", {}, AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]));
    // A manual refresh, mutation or credential change invalidates an older read.
    if (syncRequest !== controller) return;
    syncDelay = 4000;
    const recovered = (error === "unavailable" && (!space || stale)) || notice === "saved-refresh";
    if (recovered) error = undefined;
    if (notice === "saved-refresh") notice = undefined;
    if (applySnapshot(next) || recovered) render();
  } catch (failure) {
    if (syncRequest !== controller) return;
    if (["denied", "forbidden"].includes(failure.message)) {
      loseAccess();
      render();
    } else {
      syncDelay = Math.min(syncDelay * 2, 60000);
    }
  } finally {
    if (syncRequest === controller) {
      syncRequest = undefined;
      scheduleSync();
    }
  }
}

function resetAccess(nextCredential) {
  accessGeneration++;
  stopSync();
  credential = nextCredential;
  space = detailSpace = spaceFingerprint = agentInvite = memberInvite = selectedId = projectId = undefined;
  invitingMember = false;
  showHistory = false;
  parentId = undefined;
  selections.clear();
  byId("member-invite-form").reset();
  creating = stale = false;
  createTrigger = undefined;
  view = "all";
  notice = undefined;
  syncDelay = 4000;
}

function loseAccess() {
  try {
    if (localStorage.getItem(storageKey) === credential) localStorage.removeItem(storageKey);
  } catch { /* browser storage is unavailable */ }
  resetAccess();
  error = "denied";
}

async function open() {
  applySnapshot(await rpc("space.get", {}, AbortSignal.timeout(8000)));
  syncDelay = 4000;
}

async function afterWrite(unsubmittedResult) {
  stale = true;
  resetDetail();
  if (unsubmittedResult) resultDraft = { id: selectedId, text: unsubmittedResult };
  try {
    applySnapshot(await rpc("space.get", {}, AbortSignal.timeout(8000)), true);
  } catch (failure) {
    if (failure.message !== "unavailable") throw failure;
    notice = "saved-refresh";
  }
}

async function run(work, focusAfter) {
  if (busy) return;
  const previousFocus = document.activeElement;
  let completed = false;
  const generation = accessGeneration;
  stopSync();
  busy = true;
  error = undefined;
  notice = undefined;
  render();
  try {
    await work();
    completed = true;
  } catch (failure) {
    if (failure !== superseded) {
      error = Object.hasOwn(copy, failure.message) ? failure.message : "unavailable";
      if (error === "denied" || (error === "forbidden" && !space)) {
        loseAccess();
      } else if (error === "conflict") {
        stale = true;
      }
    }
  } finally {
    busy = false;
    render();
    const target = completed && focusAfter ? byId(focusAfter) : previousFocus;
    if ((document.activeElement === document.body || document.activeElement === previousFocus) &&
      (completed || generation === accessGeneration)) target?.focus();
    scheduleSync(generation !== accessGeneration && !space ? 0 : syncDelay);
  }
}

document.addEventListener("visibilitychange", () => {
  if (document.hidden) stopSync();
  else scheduleSync(syncDelay === 4000 ? 0 : syncDelay);
});
window.addEventListener("pagehide", stopSync);
window.addEventListener("pageshow", (event) => {
  if (event.persisted) scheduleSync(0);
});
window.addEventListener("storage", (event) => {
  if (event.storageArea !== localStorage || (event.key !== storageKey && event.key !== null)) return;
  if (!spaceRoute || credential === (event.newValue || undefined)) return;
  resetAccess(event.newValue || undefined);
  error = credential ? undefined : "denied";
  render();
  scheduleSync(0);
});

byId("language").onclick = () => { language = 1 - language; render(); };
byId("refresh").onclick = byId("retry").onclick = () => run(open);
byId("back-to-list").onclick = () => byId("todo-list-heading").focus();
byId("load-version").onclick = () => {
  if (creating && projectFor(space)?.archived) {
    creating = false;
    parentId = undefined;
  }
  resetDetail();
  detailSpace = space;
  render();
  byId(creating || selectedTodo() ? "todo-title" : "todo-list-heading").focus();
};
byId("keep-identity").onclick = () => {
  invite = "";
  if (error === "invalid-invite") error = undefined;
  render();
  byId(space ? "project" : "retry").focus();
};
byId("join").onclick = () => {
  if (!discardDraft()) return;
  return run(async () => {
    try { localStorage.setItem(storageKey, credential ?? ""); }
    catch { throw new Error("storage"); }
    const generation = accessGeneration;
    let joined;
    try {
      joined = await request("/join", invite);
      if (generation !== accessGeneration) throw superseded;
    } catch (failure) {
      if (generation !== accessGeneration) throw superseded;
      if (failure.message === "denied") {
        invite = "";
        throw new Error("invalid-invite");
      }
      throw failure;
    }
    invite = "";
    if (typeof joined.credential !== "string" || !joined.credential) throw new Error("unavailable");
    resetAccess(joined.credential);
    try { localStorage.setItem(storageKey, credential); }
    catch { throw new Error("storage"); }
    const snapshot = await rpc("space.get", {}, AbortSignal.timeout(8000));
    applySnapshot(snapshot, false, Object.hasOwn(joined, "projectId") ? (joined.projectId ?? snapshot.defaultProjectId) : projectHint);
  }, "todo-list-heading");
};

byId("project").onchange = (event) => {
  const id = event.currentTarget.value;
  if (busy || id === projectId || !discardDraft()) {
    render();
    return;
  }
  selections.set(projectId, selectedId);
  projectId = id;
  parentId = undefined;
  selectedId = initialTodo(space);
  creating = false;
  detailSpace = space;
  view = "all";
  agentInvite = memberInvite = notice = undefined;
  invitingMember = false;
  byId("member-invite-form").reset();
  resetDetail();
  render();
};

byId("project-history").onclick = () => { showHistory = !showHistory; render(); };

function startCreating(trigger, parent) {
  if (busy || projectFor(space)?.archived || !discardDraft()) return;
  resetDetail();
  parentId = parent;
  createTrigger = trigger;
  detailSpace = space;
  creating = true;
  render();
  field("title").focus();
}

byId("new").onclick = () => startCreating("new");
byId("new-child").onclick = () => {
  const todo = selectedTodo();
  if (todo) startCreating("new-child", todo.id);
};
byId("cancel").onclick = () => {
  if (!discardDraft()) return;
  creating = false;
  parentId = undefined;
  resetDetail();
  render();
  const trigger = byId(createTrigger);
  (trigger?.getClientRects().length ? trigger : byId("todo-list-heading")).focus();
};

function todoPatch() {
  return Object.fromEntries(["title", "description", "doneWhen"].map((name) => [name, field(name).value.trim()]));
}

function invalidField(key, input) {
  error = key;
  render();
  input.focus();
}

function update(status) {
  const todo = selectedTodo();
  const patch = todoPatch();
  if (busy || !todo || stale || detailSpace !== space || projectFor(space)?.archived) return;
  if (!patch.title) return invalidField("missing_title", field("title"));
  if ((status === "in_review" || status === "done") && !patch.doneWhen) return invalidField("missing_criteria", field("doneWhen"));
  const assignee = field("assignee").value || null;
  if (assignee !== (todo.assigneeId ?? null)) patch.assigneeId = assignee;
  if (status === "in_review" || status === "done") patch.result = field("result").value.trim() || undefined;
  const unsubmittedResult = !status ? field("result").value : undefined;
  // Capture the form and its version before the request disables the controls.
  void run(async () => {
    await rpc("space.todoUpdate", { todoId: todo.id, version: todo.version, ...patch, status });
    await afterWrite(unsubmittedResult);
  }, status ? "todo-title" : undefined);
}

form.onsubmit = (event) => {
  event.preventDefault();
  if (!creating) return update();
  if (busy || stale || detailSpace !== space || projectFor(space)?.archived) return;
  const patch = todoPatch();
  if (!patch.title) return invalidField("missing_title", field("title"));
  void run(async () => {
    const todo = await rpc("space.todoCreate", { ...patch, projectId, parentId });
    creating = false;
    parentId = undefined;
    selectedId = todo?.id;
    if (view === "review") view = "all";
    await afterWrite();
  }, "todo-title");
};
byId("start").onclick = () => update("in_progress");
byId("submit-review").onclick = () => update("in_review");
byId("finish").onclick = () => {
  if (projectFor(detailSpace)?.reviewPolicy === "assignee" && selectedTodo()?.assigneeId === detailSpace.actorId && field("assignee").value === detailSpace.actorId) update("done");
};
field("assignee").onchange = render;
form.addEventListener("input", () => {
  if (!creating && detailSpace) renderAssignments();
});
byId("withdraw").onclick = () => {
  const todo = selectedTodo();
  if (!todo || stale || detailSpace !== space || projectFor(space)?.archived || !window.confirm(message("confirm-withdraw"))) return;
  void run(async () => {
    await rpc("space.todoUpdate", { todoId: todo.id, version: todo.version, status: "open" });
    await afterWrite();
  }, "todo-title");
};
byId("reviewer-recovery").onsubmit = (event) => {
  event.preventDefault();
  const todo = selectedTodo();
  if (!todo || stale || detailSpace !== space || projectFor(space)?.archived) return;
  const assigneeId = detailSpace.role === "owner" ? byId("reviewer-picker").value : detailSpace.actorId;
  if (!assigneeId) return;
  void run(async () => {
    await rpc("space.todoUpdate", { todoId: todo.id, version: todo.version, assigneeId });
    await afterWrite();
  });
};
byId("review").onsubmit = (event) => event.preventDefault();

function decide(decision) {
  const todo = selectedTodo();
  if (!todo || !canReview(todo, detailSpace) || stale || detailSpace !== space || projectFor(space)?.archived) return;
  const feedback = byId("feedback").value.trim();
  if (decision === "changes" && !feedback) return invalidField("missing_feedback", byId("feedback"));
  void run(async () => {
    await rpc("space.todoReview", { todoId: todo.id, version: todo.version, decision, feedback: feedback || undefined });
    await afterWrite();
  }, "todo-title");
}
byId("approve").onclick = () => decide("approve");
byId("changes").onclick = () => decide("changes");

async function copyAgentInvite() {
  try {
    const url = agentInvite;
    await navigator.clipboard.writeText(url);
    if (url === agentInvite) notice = "copied";
  } catch {
    throw new Error("clipboard");
  }
}
function inviteLink(url) {
  const link = new URL(url);
  if (projectId) link.searchParams.set("project", projectId);
  return link.href;
}

byId("agent-invite").onclick = () => run(async () => {
  const { url } = await rpc("space.agentInvite", { projectId });
  agentInvite = inviteLink(url);
  await copyAgentInvite();
});
byId("agent-recopy").onclick = () => run(copyAgentInvite);
byId("member-invite-toggle").onclick = () => { invitingMember = !invitingMember; render(); };
async function copyMemberInvite() {
  try {
    const url = memberInvite;
    await navigator.clipboard.writeText(url);
    if (url === memberInvite) notice = "member-copied";
  } catch {
    throw new Error("clipboard");
  }
}
byId("member-invite-form").onsubmit = (event) => {
  event.preventDefault();
  const name = String(new FormData(event.currentTarget).get("name") ?? "").trim();
  if (space.role !== "owner" || !name) return;
  void run(async () => {
    const { url } = await rpc("space.invite", { name, projectId });
    memberInvite = inviteLink(url);
    byId("member-invite-form").reset();
    await copyMemberInvite();
  });
};
byId("member-recopy").onclick = () => run(copyMemberInvite);

if (credential) void run(open);
else {
  if (!invite) error = "denied";
  render();
}
