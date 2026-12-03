import assert from "node:assert/strict";
import { test } from "node:test";
import { createCaptureDraftStore } from "../src/lib/quickCaptureDraft.ts";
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

test("the pending mutation is shared and a reload keeps the unconfirmed save gated", () => {
  const storage = memoryStorage();
  const store = createCaptureDraftStore("capture", "", undefined, storage);
  store.edit({ text: "Submit once" });
  assert.equal(store.acquire("submit"), true);
  assert.equal(store.acquire("submit"), false);
  assert.equal(store.acquire("workspace"), false);

  const reloaded = createCaptureDraftStore("capture", "", undefined, storage);
  assert.equal(reloaded.getSnapshot().operation, null);
  assert.equal(reloaded.getSnapshot().draft.text, "Submit once");
  assert.equal(reloaded.acquire("submit"), false);
  reloaded.edit({ unconfirmed: false });
  assert.equal(reloaded.acquire("submit"), true);
  reloaded.clear();
  reloaded.release();
  assert.equal(reloaded.getSnapshot().draft.unconfirmed, false);
  assert.equal(reloaded.getSnapshot().draft.text, "");
});
