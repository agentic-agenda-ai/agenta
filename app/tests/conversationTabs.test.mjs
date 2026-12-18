import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  closedSessionTabsKey,
  closeConversationTab,
  conversationTabKey,
  openConversationTab,
  promoteDraftTab,
  readClosedSessionTabs,
  syncSessionTabs,
  writeClosedSessionTabs,
} from "../src/lib/conversation-tabs.ts";

describe("conversation tabs", () => {
  it("returns from an HTML line link to the rendered page in the same tab", () => {
    const artifact = { source: "workspace", path: "report.HTM", format: "text" };
    const tab = { kind: "artifact", sessionId: "s1", artifact };
    const source = openConversationTab({ tabs: [] }, { ...tab, artifact: { ...artifact, line: 7 } });
    const preview = openConversationTab(source, tab);
    assert.deepEqual(preview.tabs, [tab]);
    assert.equal(preview.activeKey, source.activeKey);
  });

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

  it("hides closed sessions but keeps the strip on the next open tab", () => {
    const state = {
      tabs: [
        { kind: "session", sessionId: "s1" },
        { kind: "session", sessionId: "s2" },
        { kind: "session", sessionId: "s3" },
      ],
      activeKey: conversationTabKey({ kind: "session", sessionId: "s2" }),
    };
    const synced = syncSessionTabs(state, ["s1", "s2", "s3"], {
      closedSessionIds: new Set(["s2"]),
    });
    assert.deepEqual(synced.tabs, [
      { kind: "session", sessionId: "s1" },
      { kind: "session", sessionId: "s3" },
    ]);
    assert.equal(synced.activeKey, conversationTabKey({ kind: "session", sessionId: "s3" }));
  });

  it("does not re-add a closed session that arrives from a later snapshot", () => {
    const state = syncSessionTabs({ tabs: [] }, ["s1"], { closedSessionIds: new Set(["s1"]) });
    // All sessions are closed and no draft exists, so the last one stays as a fallback.
    assert.deepEqual(state.tabs, [{ kind: "session", sessionId: "s1" }]);

    const withDraft = openConversationTab(state, { kind: "draft", draftId: "draft-1" });
    const synced = syncSessionTabs(withDraft, ["s1", "s2"], { closedSessionIds: new Set(["s1", "s2"]) });
    assert.deepEqual(synced.tabs, [{ kind: "draft", draftId: "draft-1" }]);
    assert.equal(synced.activeKey, conversationTabKey({ kind: "draft", draftId: "draft-1" }));
  });

  it("falls back to one draft when every session is closed and a draft is ensured", () => {
    const synced = syncSessionTabs(
      { tabs: [], activeKey: undefined },
      ["s1"],
      { ensureOneDraft: true, initialDraftId: "draft-1", closedSessionIds: new Set(["s1"]) },
    );
    // The closed session is the only tab and the strip never empties, so it wins over the draft.
    assert.deepEqual(synced.tabs, [{ kind: "session", sessionId: "s1" }]);

    const empty = syncSessionTabs(
      { tabs: [], activeKey: undefined },
      [],
      { ensureOneDraft: true, initialDraftId: "draft-1" },
    );
    assert.deepEqual(empty.tabs, [{ kind: "draft", draftId: "draft-1", title: undefined }]);
  });

  it("collapses hidden member session tabs while keeping drafts and utility tabs", () => {
    const lead = { kind: "session", sessionId: "lead" };
    const member = { kind: "session", sessionId: "member" };
    const artifact = { kind: "artifact", sessionId: "member", artifact: { source: "workspace", path: "report.md" } };
    const changes = { kind: "changes", sessionId: "member" };
    const draft = { kind: "draft", draftId: "draft-1" };
    const state = { tabs: [lead, member, artifact, changes, draft], activeKey: conversationTabKey(lead) };

    const synced = syncSessionTabs(state, ["lead", "member"], {
      collapsedSessionIds: new Set(["member"]),
    });
    assert.deepEqual(synced.tabs, [lead, artifact, changes, draft]);
    assert.equal(synced.activeKey, conversationTabKey(lead));

    const again = syncSessionTabs(synced, ["lead", "member", "member-2"], {
      collapsedSessionIds: new Set(["member", "member-2"]),
    });
    assert.deepEqual(again.tabs, [lead, artifact, changes, draft], "Collapsed sessions are not re-added");
  });

  it("keeps a single lead tab for many collapsed assignments", () => {
    const lead = { kind: "session", sessionId: "lead" };
    const members = Array.from({ length: 30 }, (_, index) => `member-${index + 1}`);
    const synced = syncSessionTabs(
      { tabs: [lead], activeKey: conversationTabKey(lead) },
      ["lead", ...members],
      { collapsedSessionIds: new Set(members) },
    );
    assert.deepEqual(synced.tabs, [lead]);
    assert.equal(synced.activeKey, conversationTabKey(lead));
  });

  it("keeps a manually opened member tab only while it is outside the collapsed set", () => {
    const lead = { kind: "session", sessionId: "lead" };
    const member = { kind: "session", sessionId: "member" };
    const state = { tabs: [lead, member], activeKey: conversationTabKey(member) };

    const collapsed = syncSessionTabs(state, ["lead", "member"], {
      collapsedSessionIds: new Set(["member"]),
    });
    assert.deepEqual(collapsed.tabs, [lead]);
    assert.equal(collapsed.activeKey, conversationTabKey(lead), "Active tab falls back to a visible session");

    const reopened = openConversationTab(collapsed, member);
    assert.deepEqual(syncSessionTabs(reopened, ["lead", "member"]).tabs, [lead, member]);
    const recollapsed = syncSessionTabs(reopened, ["lead", "member"], {
      collapsedSessionIds: new Set(["member"]),
    });
    assert.deepEqual(recollapsed.tabs, [lead]);
    assert.equal(recollapsed.activeKey, conversationTabKey(lead));
  });

  it("falls back to a surviving utility tab instead of an active collapsed session", () => {
    const lead = { kind: "session", sessionId: "lead" };
    const member = { kind: "session", sessionId: "member" };
    const artifact = { kind: "artifact", sessionId: "member", artifact: { source: "workspace", path: "a.ts" } };
    const state = { tabs: [lead, member, artifact], activeKey: conversationTabKey(member) };

    const synced = syncSessionTabs(state, ["lead", "member"], {
      collapsedSessionIds: new Set(["member"]),
    });
    assert.deepEqual(synced.tabs, [lead, artifact]);
    assert.equal(synced.activeKey, conversationTabKey(artifact));
  });

  it("keeps explicit close behavior separate from collapsed member tabs", () => {
    const lead = { kind: "session", sessionId: "lead" };
    const member = { kind: "session", sessionId: "member" };
    const artifact = { kind: "artifact", sessionId: "member", artifact: { source: "workspace", path: "a.ts" } };
    const state = { tabs: [lead, member, artifact], activeKey: conversationTabKey(lead) };

    const collapsed = syncSessionTabs(state, ["lead", "member"], {
      collapsedSessionIds: new Set(["member"]),
    });
    assert.deepEqual(collapsed.tabs, [lead, artifact]);

    const closed = syncSessionTabs(collapsed, ["lead", "member"], {
      closedSessionIds: new Set(["member"]),
    });
    assert.deepEqual(closed.tabs, [lead], "Explicit close still removes the session and its utility tabs");
    assert.equal(closed.activeKey, conversationTabKey(lead));
  });

  it("keeps a closed visible session as fallback when the rest are collapsed", () => {
    const lead = { kind: "session", sessionId: "lead" };
    for (const closed of [["lead"], ["lead", "child"]]) {
      const synced = syncSessionTabs({ tabs: [] }, ["lead", "child"], {
        closedSessionIds: new Set(closed),
        collapsedSessionIds: new Set(["child"]),
        ensureOneDraft: true,
      });
      assert.deepEqual(synced.tabs, [lead], `closed=${closed.join(",")}`);
      assert.equal(synced.activeKey, conversationTabKey(lead));
    }
  });

  it("persists the closed session set per todo and tolerates bad storage", () => {
    const values = new Map();
    const storage = {
      getItem: (key) => values.get(key) ?? null,
      setItem: (key, value) => { values.set(key, value); },
      removeItem: (key) => { values.delete(key); },
    };
    writeClosedSessionTabs("todo-1", new Set(["s1", "s2"]), storage);
    assert.deepEqual([...readClosedSessionTabs("todo-1", storage)], ["s1", "s2"]);
    assert.equal(values.get(closedSessionTabsKey("todo-1")), JSON.stringify(["s1", "s2"]));

    writeClosedSessionTabs("todo-1", new Set(), storage);
    assert.equal(values.has(closedSessionTabsKey("todo-1")), false);
    assert.deepEqual([...readClosedSessionTabs("todo-1", storage)], []);

    values.set(closedSessionTabsKey("todo-1"), "{not json");
    assert.deepEqual([...readClosedSessionTabs("todo-1", storage)], []);
    values.set(closedSessionTabsKey("todo-1"), JSON.stringify(["s1", 7, null]));
    assert.deepEqual([...readClosedSessionTabs("todo-1", storage)], ["s1"]);

    const broken = {
      getItem: () => { throw new Error("denied"); },
      setItem: () => { throw new Error("denied"); },
      removeItem: () => { throw new Error("denied"); },
    };
    assert.deepEqual([...readClosedSessionTabs("todo-1", broken)], []);
    writeClosedSessionTabs("todo-1", new Set(["s1"]), broken);
  });
});
