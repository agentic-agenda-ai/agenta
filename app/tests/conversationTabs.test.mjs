import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  closeConversationTab,
  conversationTabKey,
  openConversationTab,
  promoteDraftTab,
  syncSessionTabs,
} from "../src/lib/conversation-tabs.ts";

describe("conversation tabs", () => {
  it("opens and promotes side-by-side draft tabs in place without losing order", () => {
    let state = syncSessionTabs(
      { tabs: [], activeKey: undefined },
      ["s1"],
    );
    assert.deepEqual(state.tabs, [{ kind: "session", sessionId: "s1" }]);
    assert.equal(state.activeKey, conversationTabKey({ kind: "session", sessionId: "s1" }));

    state = openConversationTab(state, { kind: "draft", draftId: "draft-2", title: "新会话 2" });
    assert.equal(state.tabs.length, 2);
    assert.equal(state.tabs[1].kind, "draft");
    assert.equal(state.activeKey, conversationTabKey({ kind: "draft", draftId: "draft-2" }));

    // Promote draft-2 -> s2 in-place
    state = promoteDraftTab(state, "draft-2", "s2");
    assert.deepEqual(state.tabs, [
      { kind: "session", sessionId: "s1" },
      { kind: "session", sessionId: "s2" },
    ]);
    assert.equal(state.activeKey, conversationTabKey({ kind: "session", sessionId: "s2" }));
  });

  it("deduplicates when SSE sync adds the session before promoteDraftTab runs", () => {
    let state = {
      tabs: [
        { kind: "session", sessionId: "s1" },
        { kind: "draft", draftId: "draft-2" },
      ],
      activeKey: conversationTabKey({ kind: "draft", draftId: "draft-2" }),
    };

    // Bootstrap/SSE sync delivers s2 before promoteDraftTab
    state = syncSessionTabs(state, ["s1", "s2"]);
    assert.equal(state.tabs.length, 3);

    // promoteDraftTab removes draft-2 and activates s2 cleanly
    state = promoteDraftTab(state, "draft-2", "s2");
    assert.deepEqual(state.tabs, [
      { kind: "session", sessionId: "s1" },
      { kind: "session", sessionId: "s2" },
    ]);
    assert.equal(state.activeKey, conversationTabKey({ kind: "session", sessionId: "s2" }));
  });

  it("ensures an initial draft tab when ensured on an empty todo", () => {
    const state = syncSessionTabs(
      { tabs: [], activeKey: undefined },
      [],
      { ensureOneDraft: true, initialDraftId: "draft-1", initialDraftTitle: "新会话" },
    );
    assert.equal(state.tabs.length, 1);
    assert.deepEqual(state.tabs[0], { kind: "draft", draftId: "draft-1", title: "新会话" });
    assert.equal(state.activeKey, conversationTabKey({ kind: "draft", draftId: "draft-1" }));
  });

  it("removes closed sessions while keeping drafts and updates activeKey", () => {
    let state = {
      tabs: [
        { kind: "session", sessionId: "s1" },
        { kind: "artifact", sessionId: "s1", artifact: { source: "workspace", path: "a.ts" } },
        { kind: "draft", draftId: "draft-1" },
      ],
      activeKey: conversationTabKey({ kind: "artifact", sessionId: "s1", artifact: { source: "workspace", path: "a.ts" } }),
    };
    state = closeConversationTab(state, state.activeKey);
    assert.equal(state.activeKey, conversationTabKey({ kind: "draft", draftId: "draft-1" }));

    state = syncSessionTabs(state, []);
    assert.deepEqual(state.tabs, [{ kind: "draft", draftId: "draft-1" }]);
  });

  it("maintains canonical chronological sessionIds order when initially focused on a later session", () => {
    const initial = openConversationTab({ tabs: [] }, { kind: "session", sessionId: "s2" });
    const synced = syncSessionTabs(initial, ["s1", "s2"]);
    assert.deepEqual(synced.tabs, [
      { kind: "session", sessionId: "s1" },
      { kind: "session", sessionId: "s2" },
    ]);
    assert.equal(synced.activeKey, conversationTabKey({ kind: "session", sessionId: "s2" }));
  });

  it("uses the next surviving tab when a session and its active utility tab disappear", () => {
    const first = { kind: "session", sessionId: "s1" };
    const removed = { kind: "session", sessionId: "s2" };
    const changes = { kind: "changes", sessionId: "s2" };
    const next = { kind: "session", sessionId: "s3" };
    const state = { tabs: [first, removed, changes, next], activeKey: conversationTabKey(changes) };

    assert.deepEqual(syncSessionTabs(state, ["s1", "s3"]), {
      tabs: [first, next], activeKey: conversationTabKey(next),
    });
  });

  it("falls back to the closest surviving tab on the left before a newly added tab", () => {
    const first = { kind: "session", sessionId: "s1" };
    const left = { kind: "session", sessionId: "s2" };
    const removed = { kind: "session", sessionId: "s3" };
    const state = { tabs: [first, left, removed], activeKey: conversationTabKey(removed) };

    assert.equal(syncSessionTabs(state, ["s1", "s2", "s4"]).activeKey, conversationTabKey(left));
  });

  it("adds one tab per session from a repeated snapshot identity", () => {
    const state = syncSessionTabs({ tabs: [] }, ["s2", "s1", "s2"]);
    assert.deepEqual(state.tabs, [
      { kind: "session", sessionId: "s2" },
      { kind: "session", sessionId: "s1" },
    ]);
    assert.equal(syncSessionTabs(state, ["s2", "s1", "s2"]), state);
  });
});
