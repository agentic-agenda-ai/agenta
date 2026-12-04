"use strict";

const copy = {
  space: ["协作空间", "Collaboration spaces"],
  "join-note": ["接受邀请后，可在此浏览器查看和推进空间内的 Todo。", "Accept the invitation to view and update this space’s todos in this browser."],
  join: ["接受邀请", "Accept invitation"],
  refresh: ["刷新", "Refresh"],
  all: ["全部 Todo", "All todos"],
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
  missing_criteria: ["请填写完成标准后再提交验收。", "Add acceptance criteria before submitting for review."],
  missing_feedback: ["请填写修改意见。", "Enter feedback before requesting changes."],
  unavailable: ["操作未能完成。请刷新后重试。", "The request could not complete. Refresh and try again."],
  storage: ["请允许此站点保存数据后再接受邀请。", "Allow this site to store data before accepting the invitation."],
};

const byId = (id) => document.getElementById(id);
const setText = (id, text) => { byId(id).textContent = text; };
const show = (id, visible) => { byId(id).hidden = !visible; };
const route = location.pathname;
const spaceRoute = /^\/spaces\/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(route);
const storageKey = "agenta:space:member:" + route;
let invite = spaceRoute ? location.hash.slice(1) : "";
if (location.hash || location.search) history.replaceState(null, "", route);
let credential;
if (spaceRoute) {
  try { credential = localStorage.getItem(storageKey); } catch { /* handled before joining */ }
}
let language = navigator.language.startsWith("zh") ? 0 : 1;
const message = (key) => copy[key]?.[language] ?? "";
let space;
let selectedId;
let creating = false;
let formVersion;
let agentInvite;
let groupId = "";
let agentId = "";
let error;
let notice;
let busy = false;
let stale = false;
const form = byId("todo-form");
const field = (name) => form.elements.namedItem(name);

function render() {
  document.documentElement.lang = language === 0 ? "zh-CN" : "en";
  document.title = `${message("space")} · Agenta`;
  for (const element of document.querySelectorAll("[data-text]")) {
    element.textContent = message(element.dataset.text);
  }
  setText("language", language === 0 ? "English" : "简体中文");
  setText("title", space?.name ?? message("space"));
  setText("error", message(error));
  setText("notice", message(notice));
  show("error", !!error);
  show("notice", !!notice);
  show("invitation", !!invite);
  show("retry", !space && !!credential && !invite);
  show("board", !!space);
  show("agent-recopy", !!agentInvite);
  for (const id of ["join", "retry", "refresh", "agent-recopy"]) byId(id).disabled = busy;
  for (const id of ["new", "todo-fields", "review-fields", "agent-invite"]) byId(id).disabled = busy || stale;
  if (!space) {
    byId("todos").replaceChildren();
    resetDetail();
    return;
  }

  const actor = space.members.find((member) => member.id === space.actorId);
  setText("identity", actor ? `${actor.name} · ${message(space.role)}` : message(space.role));
  show("empty", !space.todos.length);
  byId("todos").replaceChildren(...space.todos.map((todo) => {
    const item = document.createElement("li");
    const button = document.createElement("button");
    button.type = "button";
    const status = document.createElement("span");
    status.className = "chip";
    status.textContent = message(todo.status);
    button.append(document.createTextNode(todo.title), status);
    if (todo.id === selectedId && !creating) button.setAttribute("aria-current", "true");
    button.disabled = busy;
    button.onclick = () => {
      selectedId = todo.id;
      creating = false;
      render();
      byId("todo-title").focus();
    };
    item.append(button);
    return item;
  }));
  const todo = creating ? undefined : space.todos.find((entry) => entry.id === selectedId);
  show("detail", creating || !!todo);
  if (!creating && !todo) {
    resetDetail();
    return;
  }

  setText("todo-title", creating ? message("new") : todo.title);
  byId("todo-title").tabIndex = -1;
  setText("todo-status", message(todo?.status));
  show("todo-status", !!todo);
  const editable = creating || todo.status === "open" || todo.status === "in_progress";
  const running = todo && space.runs.some((run) => run.todoId === todo.id && ["queued", "running"].includes(run.status));
  byId("todo-fields").disabled = busy || stale || running;
  show("todo-form", editable);
  show("dispatch", !creating && editable && !!space.groups.length);
  byId("dispatch-fields").disabled = busy || stale || running;
  byId("runs").replaceChildren(...space.runs.filter((run) => run.todoId === todo?.id).map((run) => {
    const item = document.createElement("li");
    const agent = space.agents.find((entry) => entry.id === run.agentId);
    item.textContent = `${agent?.name ?? "Agent"} · ${message(run.status)}`;
    return item;
  }));
  show("todo-summary", !editable);
  show("assignee-field", !creating);
  show("cancel", creating);
  show("start", todo?.status === "open");
  show("submit-review", todo?.status === "in_progress");
  show("submission-result", todo?.status === "in_progress");
  setText("save", message(creating ? "create" : "save"));
  setText("description", todo?.description ?? "");
  setText("criteria", todo?.doneWhen ?? "");
  setText("assignee", space.members.find((member) => member.id === todo?.assigneeId)?.name ?? message("unassigned"));
  const contributor = space.agents.find((agent) => agent.id === todo?.submittedBy)?.memberId ?? todo?.submittedBy;
  const ownSubmission = todo?.status === "in_review" && contributor === space.actorId;
  show("own-submission", ownSubmission);
  show("review", todo?.status === "in_review" && !ownSubmission);
  show("evidence", Boolean(todo?.result || todo?.review?.feedback));
  show("result-area", Boolean(todo?.result));
  show("feedback-area", Boolean(todo?.review?.feedback));
  setText("result", todo?.result ?? "");
  setText("previous-feedback", todo?.review?.feedback ?? "");

  const version = todo ? `${todo.id}:${todo.version}` : "new";
  const chosen = formVersion === version ? field("assignee").value : todo?.assigneeId ?? "";
  field("assignee").replaceChildren(new Option(message("unassigned"), ""), ...space.members
    .filter((member) => member.active || member.id === todo?.assigneeId)
    .map((member) => new Option(member.name, member.id)));
  field("assignee").value = chosen;
  if (formVersion !== version) {
    formVersion = version;
    groupId = agentId = "";
    for (const name of ["title", "description", "doneWhen"]) field(name).value = todo?.[name] ?? "";
    byId("feedback").value = "";
    field("result").value = "";
  }
  renderAssignments();
}

function resetDetail() {
  form.reset();
  byId("feedback").value = "";
  formVersion = undefined;
  groupId = agentId = "";
  byId("runs").replaceChildren();
  for (const id of ["todo-title", "description", "criteria", "assignee", "result", "previous-feedback"]) setText(id, "");
}

function availableAgents() {
  const group = space.groups.find((entry) => entry.id === groupId);
  return space.agents.filter((agent) => agent.active && agent.online && group?.agentIds.includes(agent.id));
}

function renderAssignments() {
  const groups = byId("dispatch-group");
  const agents = byId("dispatch-agent");
  groups.replaceChildren(new Option(message("choose-group"), ""), ...space.groups.map((group) =>
    new Option(group.name, group.id)));
  groups.value = groupId;
  agents.replaceChildren(new Option(message("choose-agent"), ""), ...availableAgents().map((agent) =>
    new Option(agent.name, agent.id)));
  agents.value = agentId;
  byId("send").disabled = !agents.value;
}

byId("dispatch-group").onchange = (event) => {
  groupId = event.currentTarget.value;
  agentId = "";
  renderAssignments();
};
byId("dispatch-agent").onchange = (event) => {
  agentId = event.currentTarget.value;
  byId("send").disabled = !agentId;
};
byId("dispatch").onsubmit = (event) => {
  event.preventDefault();
  const todo = space?.todos.find((entry) => entry.id === selectedId);
  if (!todo || creating || stale || !availableAgents().some((agent) => agent.id === agentId)) return;
  void run(async () => {
    if (!todo.doneWhen.trim()) throw new Error("missing_criteria");
    await rpc("space.todoDispatch", { todoId: todo.id, version: todo.version, groupId, agentId });
    stale = true;
    await open();
  });
};

async function request(endpoint, key, body) {
  let response;
  try {
    response = await fetch(route + endpoint, {
      method: "POST", cache: "no-store", credentials: "omit", redirect: "error",
      headers: { Authorization: "Bearer " + key, "Content-Type": "application/json" },
      body: JSON.stringify(body ?? {}),
    });
  } catch {
    throw new Error("unavailable");
  }
  if (response.status === 401) throw new Error("denied");
  if (response.status === 403) throw new Error(endpoint === "/join" ? "denied" : "forbidden");
  if (response.status === 409) throw new Error("conflict");
  if (!response.ok) throw new Error("unavailable");
  return response.json();
}

async function rpc(method, params = {}) {
  const payload = await request("/rpc", credential, { method, params });
  if (payload.error) {
    const code = payload.error.code;
    throw new Error(code === "conflict" || code === 409 ? "conflict" : "unavailable");
  }
  return payload.result;
}

async function open() {
  space = await rpc("space.get");
  stale = false;
}

async function run(work) {
  if (busy) return;
  busy = true;
  error = undefined;
  notice = undefined;
  render();
  try {
    await work();
  } catch (failure) {
    error = Object.hasOwn(copy, failure.message) ? failure.message : "unavailable";
    if (error === "denied" || (error === "forbidden" && !space)) {
      space = undefined;
      agentInvite = undefined;
      credential = undefined;
      try { localStorage.removeItem(storageKey); } catch { /* browser storage is unavailable */ }
      error = "denied";
    } else if (error === "conflict") {
      stale = true;
    }
  } finally {
    busy = false;
    render();
  }
}

byId("language").onclick = () => { language = 1 - language; render(); };
byId("refresh").onclick = byId("retry").onclick = () => run(open);
byId("join").onclick = () => run(async () => {
  try { localStorage.setItem(storageKey, credential ?? ""); }
  catch { throw new Error("storage"); }
  let joined;
  try {
    joined = await request("/join", invite);
  } catch (failure) {
    if (failure.message === "denied" && credential) {
      invite = "";
      error = "denied";
      return;
    }
    throw failure;
  }
  invite = "";
  if (typeof joined.credential !== "string" || !joined.credential) throw new Error("unavailable");
  credential = joined.credential;
  try { localStorage.setItem(storageKey, credential); }
  catch { throw new Error("storage"); }
  await open();
});

byId("new").onclick = () => {
  creating = true;
  render();
  field("title").focus();
};
byId("cancel").onclick = () => { creating = false; render(); };

function todoPatch() {
  return Object.fromEntries(["title", "description", "doneWhen"].map((name) => [name, field(name).value.trim()]));
}

function update(status) {
  const todo = space?.todos.find((entry) => entry.id === selectedId);
  const patch = todoPatch();
  if (!todo || stale || !patch.title) return;
  const assignee = field("assignee").value || null;
  if (assignee !== (todo.assigneeId ?? null)) patch.assigneeId = assignee;
  if (status === "in_review") patch.result = field("result").value.trim() || undefined;
  // Capture the form and its version before the request disables the controls.
  void run(async () => {
    if (status === "in_review" && !patch.doneWhen) throw new Error("missing_criteria");
    await rpc("space.todoUpdate", { todoId: todo.id, version: todo.version, ...patch, status });
    stale = true;
    await open();
  });
}

form.onsubmit = (event) => {
  event.preventDefault();
  if (!creating) return update();
  const patch = todoPatch();
  if (!patch.title) return;
  void run(async () => {
    const todo = await rpc("space.todoCreate", patch);
    creating = false;
    selectedId = todo?.id;
    stale = true;
    await open();
  });
};
byId("start").onclick = () => update("in_progress");
byId("submit-review").onclick = () => update("in_review");
byId("review").onsubmit = (event) => event.preventDefault();

function decide(decision) {
  const todo = space?.todos.find((entry) => entry.id === selectedId);
  if (!todo || todo.status !== "in_review" || stale) return;
  const feedback = byId("feedback").value.trim();
  void run(async () => {
    if (decision === "changes" && !feedback) throw new Error("missing_feedback");
    await rpc("space.todoReview", { todoId: todo.id, version: todo.version, decision, feedback: feedback || undefined });
    stale = true;
    await open();
  });
}
byId("approve").onclick = () => decide("approve");
byId("changes").onclick = () => decide("changes");

async function copyAgentInvite() {
  try {
    await navigator.clipboard.writeText(agentInvite);
    notice = "copied";
  } catch {
    throw new Error("clipboard");
  }
}
byId("agent-invite").onclick = () => run(async () => {
  const { url } = await rpc("space.agentInvite");
  agentInvite = url;
  await copyAgentInvite();
});
byId("agent-recopy").onclick = () => run(copyAgentInvite);

if (credential) void run(open);
else {
  if (!invite) error = "denied";
  render();
}
