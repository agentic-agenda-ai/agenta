import assert from "node:assert/strict";
import { test } from "node:test";
import { createCaptureDraftStore, submitCapture } from "../src/lib/quickCaptureDraft.ts";
import {
  captureCommandToken, captureDueAt, completeCaptureCommand, firstCaptureLine, hasCaptureContent, suggestedCaptureDate,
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

test("draft scope, custom blank criteria, and an explicit no-date survive reopening", () => {
  const storage = memoryStorage();
  const store = createCaptureDraftStore("new-project", "project", "team", storage);
  store.edit({ text: "Original draft", doneWhen: "", dueDate: "", groupChoice: "", workspaceChoice: "other" });
  const reopened = createCaptureDraftStore("new-project", "project", "team", storage);
  assert.deepEqual(reopened.getSnapshot().draft, store.getSnapshot().draft);
  const another = createCaptureDraftStore("new-support", "support", undefined, storage);
  assert.equal(another.getSnapshot().draft.text, "");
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
  assert.equal(reloaded.beginSubmission(submission), null);
  reloaded.edit({ unconfirmed: false });
  assert.deepEqual(reloaded.beginSubmission(submission), submission);
  reloaded.clear();
  reloaded.release();
  assert.equal(reloaded.getSnapshot().draft.unconfirmed, false);
  assert.equal(reloaded.getSnapshot().draft.text, "");
});

test("lost Todo and session responses keep the same submission until a confirmed result", async () => {
  const storage = memoryStorage();
  const store = createCaptureDraftStore("capture", "", undefined, storage);
  store.edit({ text: "/do Submit once" });
  const submission = {
    method: "todo.create",
    params: { requestId: "capture", title: "Submit once", plannedStartAt: "2026-12-05T08:00:00Z", workspaceIds: ["original-workspace"] },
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
