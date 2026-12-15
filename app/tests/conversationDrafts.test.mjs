import assert from "node:assert/strict";
import { test } from "node:test";
import {
  collectDraftTargets,
  conversationDraftKey,
  parseConversationDraftKey,
} from "../src/lib/conversation-drafts.ts";

test("parseConversationDraftKey parses session, todo, draft-tab, and standalone keys", () => {
  assert.deepEqual(parseConversationDraftKey(conversationDraftKey("session", "sess-1")), {
    scope: "session",
    id: "sess-1",
  });
  assert.deepEqual(parseConversationDraftKey(conversationDraftKey("todo", "todo-1")), {
    scope: "todo",
    todoId: "todo-1",
  });
  assert.deepEqual(parseConversationDraftKey(conversationDraftKey("todo", "todo-1:draft-2")), {
    scope: "todo",
    todoId: "todo-1",
    draftId: "draft-2",
  });
  assert.deepEqual(parseConversationDraftKey(conversationDraftKey("standalone", "ws-1")), {
    scope: "standalone",
    id: "ws-1",
  });
  assert.equal(parseConversationDraftKey(`${conversationDraftKey("session", "sess-1")}:stash`), null);
  assert.equal(parseConversationDraftKey("not-json"), null);
});

test("collectDraftTargets maps todo drafts, todo session drafts, and standalone session drafts", () => {
  const keys = [
    conversationDraftKey("todo", "todo-1"),
    conversationDraftKey("todo", "todo-2:draft-3"),
    conversationDraftKey("session", "sess-todo"),
    conversationDraftKey("session", "sess-standalone"),
    conversationDraftKey("standalone", "ws-1"),
    `${conversationDraftKey("session", "sess-stash")}:stash`,
  ];
  const sessions = [
    { id: "sess-todo", todoId: "todo-3" },
    { id: "sess-standalone", todoId: null },
    { id: "sess-stash", todoId: "todo-stash" },
  ];

  const targets = collectDraftTargets(keys, sessions);
  assert.deepEqual(Array.from(targets.todoIds).sort(), ["todo-1", "todo-2", "todo-3"]);
  assert.deepEqual(Array.from(targets.sessionIds).sort(), ["sess-standalone", "sess-todo"]);
  assert.equal(targets.standaloneDraftCount, 1);
});
