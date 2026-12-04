"use strict";

const copy = {
  space: ["协作空间", "Collaboration spaces"],
  "join-note": ["接受邀请后，可在此浏览器查看和推进空间内的 Todo。", "Accept the invitation to view and update this space’s todos in this browser."],
  join: ["接受邀请", "Accept invitation"],
  refresh: ["刷新", "Refresh"],
  all: ["Todo", "Todos"],
  views: ["Todo 筛选", "Todo views"],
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
  missing_criteria: ["请填写完成标准后再提交验收。", "Add acceptance criteria before submitting for review."],
  missing_feedback: ["请填写修改意见。", "Enter feedback before requesting changes."],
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
let spaceFingerprint;
let detailSpace;
let view = "all";
let syncTimer;
let syncRequest;
let syncDelay = 4000;
let accessGeneration = 0;
const rows = new Map();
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

function selectedTodo(snapshot = detailSpace) {
  return creating ? undefined : snapshot?.todos.find((todo) => todo.id === selectedId);
}

function contributor(todo, snapshot) {
  return snapshot.agents.find((agent) => agent.id === todo?.submittedBy)?.memberId ?? todo?.submittedBy;
}

function canReview(todo, snapshot) {
  const member = contributor(todo, snapshot);
  return todo?.status === "in_review" && Boolean(member && member !== snapshot.actorId);
}

function rowStatus(todo) {
  const run = space.runs.find((run) => run.todoId === todo.id && ["queued", "running"].includes(run.status));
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
  const review = space.todos.filter((todo) => todo.status === "in_review");
  setText("review-view", `${message("review-view")} ${review.length}`);
  for (const button of byId("views").querySelectorAll("button")) {
    setAttribute(button, "aria-pressed", String(button.dataset.view === view));
  }
  const todos = view === "review"
    ? [...review.filter((todo) => canReview(todo, space)), ...review.filter((todo) => !canReview(todo, space))]
    : space.todos.filter((todo) => view === "all" || todo.assigneeId === space.actorId);
  show("empty", !todos.length);
  setText("empty", message({ all: "empty", mine: "empty-mine", review: "empty-review" }[view]));
  const list = byId("todos");
  // A completed review may leave this view while its row still has keyboard focus.
  const focusedRow = Array.from(rows).find(([, item]) => item.contains(document.activeElement));
  if (focusedRow && !todos.some((todo) => todo.id === focusedRow[0])) {
    const todo = space.todos.find((entry) => entry.id === focusedRow[0]);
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
        if (creating || selectedId !== todo.id) {
          resetDetail();
          creating = false;
          selectedId = todo.id;
          detailSpace = space;
        }
        render();
        byId("todo-title").focus();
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
      space.members.find((member) => member.id === todo.assigneeId)?.name ?? message("unassigned"));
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
  show("retry", !space && !!credential && !invite);
  show("board", !!space);
  show("agent-recopy", !!agentInvite);
  for (const id of ["join", "retry", "refresh", "agent-recopy", "new", "agent-invite"]) disable(id, busy);
  if (!space) {
    byId("todos").replaceChildren();
    rows.clear();
    for (const id of ["identity", "my-agents", "submitted-by", "todo-status"]) setText(id, "");
    resetDetail();
    show("detail", false);
    return;
  }

  const actor = space.members.find((member) => member.id === space.actorId);
  setText("identity", actor ? `${actor.name} · ${message(space.role)}` : message(space.role));
  const myAgents = space.agents.filter((agent) => agent.active && agent.memberId === space.actorId);
  setText("my-agents", myAgents.map((agent) => `${agent.name} · ${message(agent.online ? "online" : "offline")}`).join(" / "));
  show("my-agents", myAgents.length > 0);
  renderList();

  const todo = selectedTodo();
  show("detail", creating || !!todo);
  if (!creating && !todo) {
    resetDetail();
    return;
  }

  const pending = detailSpace !== space;
  const locked = busy || stale || pending;
  show("version-notice", pending);
  disable("load-version", busy);
  setText("todo-title", creating ? message("new") : todo.title);
  setText("todo-status", message(todo?.status));
  show("todo-status", !!todo);
  if (todo) setAttribute(byId("todo-status"), "data-status", todo.status);
  const editable = creating || todo.status === "open" || todo.status === "in_progress";
  const runs = space.runs.filter((run) => run.todoId === todo?.id);
  const running = runs.some((run) => ["queued", "running"].includes(run.status));
  disable("todo-fields", busy || (running && !pending));
  disable("dispatch-fields", busy || (running && !pending));
  disable("review-fields", busy);
  for (const id of ["save", "start", "submit-review", "approve", "changes", "send"]) {
    setAttribute(byId(id), "aria-disabled", String(locked));
  }
  show("todo-form", editable);
  show("dispatch", !creating && editable && !!detailSpace.groups.length);
  const runLabels = runs.map((run) => {
    const agent = space.agents.find((entry) => entry.id === run.agentId);
    return `${agent?.name ?? "Agent"} · ${runStatus(run)}`;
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
  show("submit-review", todo?.status === "in_progress");
  show("submission-result", todo?.status === "in_progress");
  setText("save", message(creating ? "create" : "save"));
  setText("description", todo?.description || "—");
  setText("criteria", todo?.doneWhen || "—");
  setText("assignee", detailSpace.members.find((member) => member.id === todo?.assigneeId)?.name ?? message("unassigned"));
  const submitter = detailSpace.agents.find((agent) => agent.id === todo?.submittedBy) ??
    detailSpace.members.find((member) => member.id === todo?.submittedBy);
  setText("submitted-by", submitter ? `${message("submitted-by")} · ${submitter.name}` : "");
  show("submitted-by", !!submitter);
  show("own-submission", todo?.status === "in_review" && contributor(todo, detailSpace) === detailSpace.actorId);
  show("review", canReview(todo, detailSpace));
  show("evidence", Boolean(todo?.result || todo?.review?.feedback));
  show("result-area", Boolean(todo?.result));
  show("feedback-area", Boolean(todo?.review?.feedback));
  setText("result", todo?.result ?? "");
  setText("previous-feedback", todo?.review?.feedback ?? "");

  const version = todo ? `${todo.id}:${todo.version}` : "new";
  const chosen = formVersion === version ? field("assignee").value : todo?.assigneeId ?? "";
  renderOptions(field("assignee"), "unassigned", assignees(detailSpace, todo), chosen);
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

function assignees(snapshot, todo) {
  return snapshot.members.filter((member) => member.active || member.id === todo?.assigneeId);
}

function availableAgents(snapshot = detailSpace) {
  const group = snapshot.groups.find((entry) => entry.id === groupId);
  return snapshot.agents.filter((agent) => agent.active && agent.online && group?.agentIds.includes(agent.id));
}

function renderOptions(select, placeholder, entries, selected) {
  const options = [[message(placeholder), ""], ...entries.map((entry) => [entry.name, entry.id])];
  const previous = Array.from(select.options, (option) => [option.text, option.value]);
  if (fingerprint(options) !== fingerprint(previous)) {
    select.replaceChildren(...options.map(([text, value]) => new Option(text, value)));
  }
  const value = options.some(([, id]) => id === selected) ? selected : "";
  if (select.value !== value) select.value = value;
}

function renderAssignments() {
  renderOptions(byId("dispatch-group"), "choose-group", detailSpace.groups, groupId);
  renderOptions(byId("dispatch-agent"), "choose-agent", availableAgents(), agentId);
  disable("send", !byId("dispatch-agent").value);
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
  disable("send", !agentId);
};
byId("dispatch").onsubmit = (event) => {
  event.preventDefault();
  const todo = selectedTodo();
  if (!todo || stale || detailSpace !== space || !availableAgents().some((agent) => agent.id === agentId)) return;
  void run(async () => {
    if (!todo.doneWhen.trim()) throw new Error("missing_criteria");
    await rpc("space.todoDispatch", { todoId: todo.id, version: todo.version, groupId, agentId });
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
  if (response.status === 409) throw new Error("conflict");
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

function protectsDraft(next, todo) {
  const active = document.activeElement;
  const assignee = field("assignee").value;
  const editing = byId("detail").contains(active) && active.matches("input, textarea, select, button");
  const draft = ["title", "description", "doneWhen"].some((name) => field(name).value !== (todo[name] ?? "")) ||
    assignee !== (todo.assigneeId ?? "") || field("result").value || byId("feedback").value || groupId || agentId;
  if (!editing && !draft) return false;

  const latest = selectedTodo(next);
  if (latest?.version !== todo.version || canReview(latest, next) !== canReview(todo, detailSpace)) return true;
  if (assignee && !assignees(next, latest).some((member) => member.id === assignee)) return true;
  if (groupId && !next.groups.some((group) => group.id === groupId)) return true;
  if (agentId && !availableAgents(next).some((agent) => agent.id === agentId)) return true;
  if (active === field("assignee")) return fingerprint(assignees(next, latest)) !== fingerprint(assignees(detailSpace, todo));
  if (active === byId("dispatch-group")) return fingerprint(next.groups) !== fingerprint(detailSpace.groups);
  return active === byId("dispatch-agent") && fingerprint(availableAgents(next)) !== fingerprint(availableAgents());
}

function applySnapshot(next, replaceDetail = false) {
  const nextFingerprint = fingerprint(next);
  if (!space || next.actorId !== space.actorId) {
    resetDetail();
    creating = false;
    selectedId = (next.todos.find((todo) => canReview(todo, next)) ??
      next.todos.find((todo) => todo.assigneeId === next.actorId) ?? next.todos[0])?.id;
  }
  const todo = selectedTodo();
  const wasStale = stale;
  const wasPending = detailSpace !== space;
  stale = false;
  if (replaceDetail) resetDetail();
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
    const recovered = error === "unavailable" && (!space || stale);
    if (recovered) error = undefined;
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
  space = detailSpace = spaceFingerprint = agentInvite = selectedId = undefined;
  creating = stale = false;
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

async function afterWrite() {
  stale = true;
  resetDetail();
  applySnapshot(await rpc("space.get", {}, AbortSignal.timeout(8000)), true);
}

async function run(work) {
  if (busy) return;
  const generation = accessGeneration;
  stopSync();
  busy = true;
  error = undefined;
  notice = undefined;
  render();
  try {
    await work();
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
byId("load-version").onclick = () => {
  resetDetail();
  detailSpace = space;
  render();
  byId("todo-title").focus();
};
byId("join").onclick = () => run(async () => {
  try { localStorage.setItem(storageKey, credential ?? ""); }
  catch { throw new Error("storage"); }
  const generation = accessGeneration;
  let joined;
  try {
    joined = await request("/join", invite);
    if (generation !== accessGeneration) throw superseded;
  } catch (failure) {
    if (generation !== accessGeneration) throw superseded;
    if (failure.message === "denied" && credential) {
      invite = "";
      error = "denied";
      return;
    }
    throw failure;
  }
  invite = "";
  if (typeof joined.credential !== "string" || !joined.credential) throw new Error("unavailable");
  resetAccess(joined.credential);
  render();
  try { localStorage.setItem(storageKey, credential); }
  catch { throw new Error("storage"); }
  await open();
});

byId("new").onclick = () => {
  resetDetail();
  detailSpace = space;
  creating = true;
  render();
  field("title").focus();
};
byId("cancel").onclick = () => { creating = false; render(); };

function todoPatch() {
  return Object.fromEntries(["title", "description", "doneWhen"].map((name) => [name, field(name).value.trim()]));
}

function update(status) {
  const todo = selectedTodo();
  const patch = todoPatch();
  if (!todo || stale || detailSpace !== space || !patch.title) return;
  const assignee = field("assignee").value || null;
  if (assignee !== (todo.assigneeId ?? null)) patch.assigneeId = assignee;
  if (status === "in_review") patch.result = field("result").value.trim() || undefined;
  // Capture the form and its version before the request disables the controls.
  void run(async () => {
    if (status === "in_review" && !patch.doneWhen) throw new Error("missing_criteria");
    await rpc("space.todoUpdate", { todoId: todo.id, version: todo.version, ...patch, status });
    await afterWrite();
  });
}

form.onsubmit = (event) => {
  event.preventDefault();
  if (!creating) return update();
  if (stale || detailSpace !== space) return;
  const patch = todoPatch();
  if (!patch.title) return;
  void run(async () => {
    const todo = await rpc("space.todoCreate", patch);
    creating = false;
    selectedId = todo?.id;
    await afterWrite();
  });
};
byId("start").onclick = () => update("in_progress");
byId("submit-review").onclick = () => update("in_review");
byId("review").onsubmit = (event) => event.preventDefault();

function decide(decision) {
  const todo = selectedTodo();
  if (!todo || !canReview(todo, detailSpace) || stale || detailSpace !== space) return;
  const feedback = byId("feedback").value.trim();
  void run(async () => {
    if (decision === "changes" && !feedback) throw new Error("missing_feedback");
    await rpc("space.todoReview", { todoId: todo.id, version: todo.version, decision, feedback: feedback || undefined });
    await afterWrite();
  });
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
