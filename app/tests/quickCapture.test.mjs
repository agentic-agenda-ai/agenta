import assert from "node:assert/strict";
import { test } from "node:test";
import { createCaptureDraftStore, sharedCaptureRejection, submitCapture } from "../src/lib/quickCaptureDraft.ts";
import {
  captureCommandToken, captureDueAt, capturePlannedStartAt, captureTodoTitle, captureTodoTitleLimit,
  completeCaptureCommand, firstCaptureLine, hasCaptureContent,
  suggestedCaptureDate, suggestedCaptureStart,
} from "../src/lib/quickCaptureInput.ts";

function memoryStorage() {
  const values = new Map();
  return {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
    removeItem: (key) => values.delete(key),
  };
}

test("command completion replaces only the first token and puts the caret before the draft body", () => {
  const text = "  /to：Draft title\nKeep all details";
  const token = captureCommandToken(text, 5);
  assert.equal(token.query, "/to");
  assert.deepEqual(completeCaptureCommand(text, token, "/todo"), {
    text: "  /todo：Draft title\nKeep all details", caret: 8,
  });
  assert.equal(captureCommandToken(text, text.length), undefined);
  assert.equal(captureCommandToken("Draft title\n/to", 15), undefined);
  assert.equal(captureCommandToken(text, -1), undefined);
  assert.deepEqual(completeCaptureCommand("/", captureCommandToken("/", 1), "/do"), {
    text: "/do ", caret: 4,
  });
});

test("invisible-only input is empty and the title comes from the first visible line", () => {
  assert.equal(hasCaptureContent(" \u200b\u2060\r\n\u0000"), false);
  assert.equal(hasCaptureContent("👩‍💻"), true);
  assert.equal(firstCaptureLine("\u200b\r\n  \rFirst real line\nFull details"), "First real line");
  assert.equal(firstCaptureLine("\u200b\n"), "");
});

test("a Todo title counts Unicode code points and flags input that needs a short title", () => {
  const title = "🧪".repeat(captureTodoTitleLimit);
  assert.equal(captureTodoTitleLimit, 80);
  assert.deepEqual(captureTodoTitle(title), { title, length: 80, needsShortening: false });
  assert.deepEqual(captureTodoTitle(`${title}字`), { title: `${"🧪".repeat(79)}…`, length: 81, needsShortening: true });
  assert.deepEqual(captureTodoTitle("短标题\n保留详细要求"), { title: "短标题", length: 3, needsShortening: true });
  assert.equal(captureTodoTitle("短标题\u2028另一行").needsShortening, true);
  assert.equal(captureTodoTitle("\u200b").title, "");
});

test("a deadline cue supplies a local date while incidental date words remain text", () => {
  const friday = new Date(2026, 11, 4, 22);
  assert.equal(suggestedCaptureDate("整理今天的会议纪要", friday), "");
  assert.equal(suggestedCaptureDate("整理周五前台排班", friday), "");
  assert.equal(suggestedCaptureDate("Review tomorrow’s agenda", friday), "");
  assert.equal(suggestedCaptureDate("Review by tomorrow", friday), "2026-12-05");
  assert.equal(suggestedCaptureDate("整理纪要，截止时间：今天", friday), "2026-12-04");
  assert.equal(suggestedCaptureDate("整理纪要，明天截止", friday), "2026-12-05");
  assert.equal(suggestedCaptureDate("Upload by Friday", friday), "2026-12-04");
  assert.equal(suggestedCaptureDate("下周一前提交", friday), "2026-12-07");
  assert.equal(suggestedCaptureDate("Upload by next Friday", friday), "2026-12-11");
});

test("the selected day is serialized at 18:00 local time and can be cleared", () => {
  assert.equal(captureDueAt(""), null);
  assert.equal(captureDueAt("2026-02-31"), null);
  assert.equal(captureDueAt("2026-03-08"), new Date(2026, 2, 8, 18).toISOString());
});

test("CAP relative deadlines beyond tomorrow carry through to the next year", () => {
  const now = new Date(2026, 11, 31, 22);
  assert.equal(suggestedCaptureDate("后天截止", now), "2027-01-02");
  assert.equal(suggestedCaptureDate("截止：大后天", now), "2027-01-03");
  assert.equal(suggestedCaptureDate("Send by the day after tomorrow", now), "2027-01-02");
  assert.equal(suggestedCaptureDate("Read the day after tomorrow's agenda", now), "");
});

test("CAP invalid planned starts never serialize as a different calendar day or time", () => {
  assert.equal(capturePlannedStartAt("2026-02-30T09:00"), null);
  assert.equal(capturePlannedStartAt("2026-04-04T24:00"), null);
  assert.equal(capturePlannedStartAt("bad-start"), null);
  assert.equal(capturePlannedStartAt("2026-04-04T08:09"), new Date(2026, 3, 4, 8, 9).toISOString());
});

test("a Chinese relative day and explicit clock yield a local planned start", () => {
  const now = new Date(2026, 11, 31, 10);
  assert.equal(suggestedCaptureStart("明天下午3点 复盘飞书开发任务", now), "2027-01-01T15:00");
  assert.equal(suggestedCaptureStart("今天上午九点半开会", now), "2026-12-31T09:30");
  assert.equal(suggestedCaptureStart("后天 18：05 复盘", now), "2027-01-02T18:05");
  assert.equal(suggestedCaptureStart("明天 12 AM 开会", now), "2027-01-01T00:00");
  assert.equal(suggestedCaptureStart("明天 12:35 pm 开会", now), "2027-01-01T12:35");
  assert.equal(suggestedCaptureStart("复盘安排在明天 3 PM", now), "2027-01-01T15:00");
});

test("vague, invalid, conflicting, and deadline times yield no planned start", () => {
  const now = new Date(2026, 11, 4);
  for (const text of [
    "复盘明天的工作", "明天下午复盘", "明天 3 个任务", "3 PM 开会", "Tomorrow at 3 PM",
    "明天 24:00 复盘", "明天 15:65 复盘", "明天 15:6 复盘", "明天下午13点复盘",
    "明天 0 PM 复盘", "明天上午 3 PM 复盘", "明天 15:30:45 复盘", "明天3点或后天4点复盘",
    "截止时间：明天下午3点", "明天下午3点前复盘", "截至后天下午3点", "明天3点准备，周五截止",
    "明天3点钟前复盘", "明天3点左右复盘", "大后天3点开会", "明天零十点开会",
  ]) assert.equal(suggestedCaptureStart(text, now), "", text);
});

test("a Todo draft keeps its title, initial prompt, and explicit blank fields on reopening", () => {
  const storage = memoryStorage();
  const store = createCaptureDraftStore("new-project", "project", "team", storage);
  store.edit({ text: "Original draft", initialPrompt: "First step\nSecond step", doneWhen: "", dueDate: "",
    groupChoice: "", workspaceChoice: "other" });
  const reopened = createCaptureDraftStore("new-project", "project", "team", storage);
  assert.deepEqual(reopened.getSnapshot().draft, store.getSnapshot().draft);
  const another = createCaptureDraftStore("new-support", "support", undefined, storage);
  assert.equal(another.getSnapshot().draft.text, "");
  assert.equal(another.getSnapshot().draft.initialPrompt, "");
  assert.equal(another.getSnapshot().draft.workspaceChoice, "support");
  reopened.clear();
  assert.equal(storage.getItem("new-project"), null);
  assert.equal(reopened.getSnapshot().draft.groupChoice, "team");
});

test("a legacy unconfirmed draft still requires a manual check", () => {
  const storage = memoryStorage();
  storage.setItem("capture", JSON.stringify({ text: "Submit once", unconfirmed: true }));
  const submission = { method: "inbox.capture", params: { requestId: "inbox", text: "Submit once", kind: "capture" } };
  const reloaded = createCaptureDraftStore("capture", "", undefined, storage);
  assert.equal(reloaded.getSnapshot().operation, null);
  assert.equal(reloaded.getSnapshot().draft.text, "Submit once");
  assert.equal(reloaded.getSnapshot().draft.initialPrompt, null);
  assert.equal(reloaded.beginSubmission(submission), null);
  reloaded.edit({ unconfirmed: false });
  assert.deepEqual(reloaded.beginSubmission(submission), submission);
  reloaded.clear();
  reloaded.release();
  assert.equal(reloaded.getSnapshot().draft.unconfirmed, false);
  assert.equal(reloaded.getSnapshot().draft.text, "");
});

test("CAP restoring defaults persists even when the entry has a scoped directory and group", () => {
  const storage = memoryStorage();
  const store = createCaptureDraftStore("capture", "repo", "former-group", storage);
  store.edit({ text: "Draft", workspaceChoice: null, groupChoice: null });
  const reloaded = createCaptureDraftStore("capture", "repo", "former-group", storage);
  assert.equal(reloaded.getSnapshot().draft.groupChoice, null);
  assert.equal(reloaded.getSnapshot().draft.workspaceChoice, null);
});

test("CAP checkout mode and base branch persist across reopening and ignore invalid values", () => {
  const storage = memoryStorage();
  const store = createCaptureDraftStore("todo", "repo", undefined, storage);
  store.edit({ text: "Local task", checkoutMode: "local", baseBranch: "  feature/release  " });
  const reopened = createCaptureDraftStore("todo", "repo", undefined, storage);
  assert.equal(reopened.getSnapshot().draft.checkoutMode, "local");
  assert.equal(reopened.getSnapshot().draft.baseBranch, "feature/release");

  storage.setItem(
    "capture-invalid",
    JSON.stringify({ text: "Saved", checkoutMode: "invalid-mode", baseBranch: "   " }),
  );
  const sanitized = createCaptureDraftStore("capture-invalid", "repo", undefined, storage);
  assert.equal(sanitized.getSnapshot().draft.checkoutMode, null);
  assert.equal(sanitized.getSnapshot().draft.baseBranch, null);
});

test("CAP an in-flight shared create persists its review destination before the first reply", () => {
  const storage = memoryStorage();
  const store = createCaptureDraftStore("capture", "", undefined, storage);
  const target = { spaceId: "space", projectId: "project", spaceName: "Team", projectName: "Backlog" };
  store.edit({ text: "Draft" });
  assert.equal(store.beginSharedSubmission(target), true);
  assert.equal(store.beginSharedSubmission(target), false);
  const reloaded = createCaptureDraftStore("capture", "", undefined, storage);
  assert.deepEqual(reloaded.getSnapshot().draft.sharedReview, target);
  assert.equal(reloaded.beginSharedSubmission(target), false);
  assert.equal(sharedCaptureRejection(new Error("项目已归档")), "项目已归档");
  assert.equal(sharedCaptureRejection(new Error("无法连接协作空间服务器")), null);
});

test("lost Todo and session responses keep the same submission until a confirmed result", async () => {
  const storage = memoryStorage();
  const store = createCaptureDraftStore("capture", "", undefined, storage);
  store.edit({ text: "/do Submit once", initialPrompt: "Run the regression\nReport the result" });
  const submission = {
    method: "todo.create",
    params: { requestId: "capture", title: "Submit once", description: "Run the regression\nReport the result",
      plannedStartAt: "2026-12-05T08:00:00Z", workspaceIds: ["original-workspace"] },
    start: true,
  };
  const calls = [];
  const lostReplies = new Set(["todo.create", "session.create"]);
  async function rpc(method, params) {
    calls.push([method, params]);
    if (lostReplies.delete(method)) throw new Error("Reply lost");
    return { id: method === "todo.create" ? "todo" : "session" };
  }
  assert.deepEqual(store.beginSubmission(submission), submission);
  assert.equal(store.beginSubmission(), null);
  assert.equal(store.acquireWorkspace(), false);
  await assert.rejects(submitCapture(submission, rpc), /Reply lost/);
  store.release();

  const reloaded = createCaptureDraftStore("capture", "", undefined, storage);
  assert.equal(reloaded.getSnapshot().draft.text, "/do Submit once");
  assert.equal(reloaded.getSnapshot().draft.initialPrompt, submission.params.description);
  await assert.rejects(submitCapture(reloaded.beginSubmission(), rpc), /Reply lost/);
  reloaded.release();
  assert.deepEqual(await submitCapture(reloaded.beginSubmission(), rpc), {
    kind: "todo", todo: { id: "todo" }, session: { id: "session" },
  });
  reloaded.clear();
  reloaded.release();
  assert.equal(reloaded.beginSubmission(), null);
  assert.equal(storage.getItem("capture"), null);
  assert.deepEqual(calls, [
    ["todo.create", submission.params],
    ["todo.create", submission.params],
    ["session.create", { todoId: "todo", requestId: "capture" }],
    ["todo.create", submission.params],
    ["session.create", { todoId: "todo", requestId: "capture" }],
  ]);
});

test("editing after a manual check changes the request only when the payload changes", () => {
  const store = createCaptureDraftStore("capture", "");
  const original = { method: "inbox.capture", params: { requestId: "original", text: "Draft", kind: "capture" } };
  store.beginSubmission(original);
  store.release();
  store.edit({ editingPending: true });
  assert.deepEqual(store.beginSubmission({
    ...original, params: { ...original.params, requestId: "unused" },
  }), original);
  store.release();
  store.edit({ editingPending: true, text: "Revised draft" });
  const revised = { ...original, params: { ...original.params, requestId: "new", text: "Revised draft" } };
  assert.deepEqual(store.beginSubmission(revised), revised);
});
