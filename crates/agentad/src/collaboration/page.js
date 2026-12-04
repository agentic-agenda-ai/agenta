"use strict";

const byId = (id) => document.getElementById(id);
const copy = {
  title: ["共享 Todo", "Shared Todo"],
  language: ["English", "中文"],
  "invitation-note": ["接受后，此浏览器可以访问这条共享 Todo。", "Accept to give this browser access to the shared Todo."],
  accept: ["接受邀请", "Accept invitation"],
  "progress-label": ["进度", "Progress"],
  "criteria-label": ["完成标准", "Acceptance criteria"],
  "review-label": ["共同验收", "Joint acceptance"],
  "feedback-label": ["验收意见（提出修改时必填）", "Feedback (required when requesting changes)"],
  changes: ["提出修改", "Request changes"],
  approve: ["同意验收", "Approve"],
  refresh: ["刷新", "Refresh"],
  retry: ["重试", "Retry"],
  waiting_for_submission: ["等待 owner 发布当前验收版本。", "Waiting for the owner to publish the current review."],
  waiting_for_reviewer: ["等待你的决定。", "Your decision is pending."],
  approved: ["你已同意。等待 owner 完成验收。", "You approved. Waiting for the owner to complete acceptance."],
  changes_requested: ["你已提出修改。", "You requested changes."],
  returned: ["owner 已退回本次验收。", "The owner returned this submission."],
  completed: ["双方已验收，Todo 已完成。", "Both reviewers accepted. The Todo is complete."],
  done: ["已完成", "Complete"],
  access_denied: ["当前邀请或访问凭证已失效。", "This invitation or credential is no longer valid."],
  review_conflict: ["验收版本或决定已变化。请刷新后重试。", "The review or decision changed. Refresh and try again."],
  unavailable: ["暂时无法连接。请重试。", "Unable to connect. Try again."],
  no_criteria: ["暂无已分享的完成标准", "No acceptance criteria are currently shared"],
  missing_feedback: ["请填写修改意见。", "Enter your feedback before requesting changes."],
  storage: ["浏览器无法保存访问凭证。请启用此站点的存储后再接受邀请。", "Allow site storage in this browser before accepting the invitation."],
};

const route = location.pathname;
const storageKey = "agenta-share:" + route;
let invite = location.hash.slice(1);
if (invite) history.replaceState(null, "", route);
let credential;
try { credential = localStorage.getItem(storageKey); } catch { /* surfaced on accept */ }
let language = navigator.language.startsWith("zh") ? 0 : 1;
let todo;
let error;
let busy = false;
const message = (key) => copy[key][language];

function render() {
  document.documentElement.lang = language === 0 ? "zh-CN" : "en";
  document.title = message("title") + " · Agenta";
  for (const id of ["language", "invitation-note", "accept", "progress-label", "criteria-label",
    "review-label", "feedback-label", "changes", "approve", "refresh", "retry"]) {
    byId(id).textContent = message(id);
  }
  byId("title").textContent = todo?.title ?? message("title");
  byId("error").hidden = !error;
  byId("error").textContent = error ? message(error) : "";
  byId("invitation").hidden = !invite || (!!credential && error !== "access_denied");
  byId("todo").hidden = !todo;
  byId("retry").hidden = !!todo || !credential || !error || error === "access_denied";
  for (const id of ["accept", "refresh", "approve", "changes", "retry"]) byId(id).disabled = busy;
  if (!todo) return;

  byId("goal").textContent = todo.goal;
  byId("goal").hidden = !todo.goal;
  byId("progress").textContent = todo.completed ? message("done") : todo.progress + "%";
  byId("criteria").textContent = todo.criteria || message("no_criteria");
  const review = todo.review;
  byId("review").hidden = !review;
  if (!review) return;
  byId("decision").textContent = message(review.state);
  byId("evidence").hidden = !review.evidence;
  byId("evidence").textContent = review.evidence ?? "";
  byId("comment").hidden = !review.feedback;
  byId("comment").textContent = review.feedback ?? "";
  byId("review-form").hidden = review.state !== "waiting_for_reviewer";
}

async function request(endpoint, key, method = "GET", body) {
  const response = await fetch(route + endpoint, {
    method, cache: "no-store", credentials: "omit", redirect: "error",
    headers: { Authorization: "Bearer " + key, ...(body ? { "Content-Type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (response.status === 401) throw new Error("access_denied");
  if (response.status === 409) throw new Error("review_conflict");
  if (!response.ok) throw new Error("unavailable");
  if (response.status !== 204) return response.json();
}

async function run(work) {
  if (busy) return;
  busy = true;
  error = undefined;
  render();
  try {
    await work();
  } catch (failure) {
    const code = failure.message;
    error = Object.hasOwn(copy, code) ? code : "unavailable";
    if (error === "access_denied") todo = undefined;
  } finally {
    busy = false;
    render();
  }
}

async function open() {
  const fresh = await request("/todo", credential);
  if (fresh.review?.version !== todo?.review?.version) byId("feedback").value = "";
  todo = fresh;
}

byId("language").onclick = () => { language = 1 - language; render(); };
byId("refresh").onclick = byId("retry").onclick = () => run(open);
byId("accept").onclick = () => run(async () => {
  // Check storage before consuming the one-time invitation.
  try { localStorage.setItem(storageKey, credential ?? ""); }
  catch { throw new Error("storage"); }
  const result = await request("/accept", invite, "POST");
  credential = result.credential;
  invite = "";
  try { localStorage.setItem(storageKey, credential); }
  catch { throw new Error("storage"); }
  await open();
});

function decide(decision) {
  const version = todo?.review?.version;
  const feedback = byId("feedback").value.trim();
  if (!version) return;
  void run(async () => {
    if (decision === "changes" && !feedback) throw new Error("missing_feedback");
    await request("/review", credential, "POST", { version, decision, feedback });
    byId("feedback").value = "";
    await open();
  });
}
byId("approve").onclick = () => decide("approve");
byId("changes").onclick = () => decide("changes");
if (credential) void run(open);
else {
  if (!invite) error = "access_denied";
  render();
}
