import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  closeConversationTab,
  conversationTabKey,
  disambiguateExternalFileLabels,
  externalFileTabTitle,
  isConversationUtilityTab,
  openConversationTab,
  readWindowConversationUtilityTabs,
  syncSessionTabs,
  writeWindowConversationUtilityTabs,
} from "../src/lib/conversation-tabs.ts";

function externalFile(overrides = {}) {
  return {
    path: "/Users/me/.agents/skills/demo/SKILL.md",
    displayPath: "~/.agents/skills/demo/SKILL.md",
    title: "SKILL.md",
    format: "markdown",
    updatedAt: "2026-01-01T00:00:00Z",
    ...overrides,
  };
}

function fileTab(sessionId, file, line, column) {
  return {
    kind: "file",
    sessionId,
    file: {
      ...file,
      ...(line !== undefined ? { line } : {}),
      ...(column !== undefined ? { column } : {}),
    },
  };
}

describe("conversation file tabs", () => {
  it("keys read-only file tabs by absolute path across sessions", () => {
    const file = externalFile();
    const first = fileTab("s1", file, 12, 4);
    const second = fileTab("s2", file, 99);
    const expected = JSON.stringify(["file", file.path]);
    assert.equal(conversationTabKey(first), expected);
    assert.equal(conversationTabKey(second), expected);
    assert.notEqual(conversationTabKey(fileTab("s1", externalFile({ path: "/tmp/other.md" }))), expected);
  });

  it("reuses one file tab and refreshes its line, column and owner session", () => {
    const file = externalFile();
    let state = {
      tabs: [
        { kind: "session", sessionId: "s1" },
        { kind: "session", sessionId: "s2" },
      ],
      activeKey: conversationTabKey({ kind: "session", sessionId: "s1" }),
    };

    state = openConversationTab(state, fileTab("s1", file, 12, 4));
    const key = conversationTabKey(fileTab("s1", file));
    assert.equal(state.tabs.length, 3);
    assert.equal(state.activeKey, key);
    let current = state.tabs.find((tab) => tab.kind === "file");
    assert.equal(current.file.line, 12);
    assert.equal(current.file.column, 4);

    state = openConversationTab(state, fileTab("s1", file, 88));
    assert.equal(state.tabs.length, 3);
    current = state.tabs.find((tab) => tab.kind === "file");
    assert.equal(current.file.line, 88);
    assert.equal(current.file.column, undefined);

    state = openConversationTab(state, fileTab("s2", file, 88));
    assert.equal(state.tabs.filter((tab) => tab.kind === "file").length, 1, "Same path dedupes across sessions");
    current = state.tabs.find((tab) => tab.kind === "file");
    assert.equal(current.sessionId, "s2");
    assert.equal(state.activeKey, key);

    // Re-selecting the same file tab with no new location preserves state identity.
    assert.equal(openConversationTab(state, fileTab("s2", file, 88)), state);
  });

  it("does not treat file tabs as cached utility tabs that reopen automatically", () => {
    const file = externalFile();
    const tab = fileTab("s1", file);
    const artifactTab = {
      kind: "artifact",
      sessionId: "s1",
      artifact: { source: "workspace", path: "report.md" },
    };
    assert.equal(isConversationUtilityTab(tab), false);
    assert.equal(isConversationUtilityTab(artifactTab), true);

    const todoId = "file-tabs-utility-cache";
    const cached = [tab, artifactTab].filter((entry) => isConversationUtilityTab(entry));
    // Mirrors ConversationArtifacts: the active key is kept only when it belongs to a utility tab.
    const activeKey = cached.some((entry) => conversationTabKey(entry) === conversationTabKey(tab))
      ? conversationTabKey(tab)
      : undefined;
    writeWindowConversationUtilityTabs(todoId, cached, activeKey);
    assert.deepEqual(readWindowConversationUtilityTabs(todoId), {
      tabs: [artifactTab],
      activeKey: undefined,
    });
    writeWindowConversationUtilityTabs(todoId, [], undefined);
    assert.equal(readWindowConversationUtilityTabs(todoId), undefined);
  });

  it("keeps file tabs while their owner session is visible and closes them with it", () => {
    const file = externalFile();
    const tab = fileTab("s1", file);
    const session = { kind: "session", sessionId: "s1" };
    const draft = { kind: "draft", draftId: "draft-1" };
    const state = {
      tabs: [session, tab, draft],
      activeKey: conversationTabKey(tab),
    };

    const synced = syncSessionTabs(state, ["s1"]);
    assert.deepEqual(synced.tabs, [session, tab, draft]);
    assert.equal(synced.activeKey, conversationTabKey(tab));

    const closed = syncSessionTabs(state, ["s1"], { closedSessionIds: new Set(["s1"]) });
    assert.deepEqual(closed.tabs, [draft], "Explicitly closing the session closes its file tab");
    assert.equal(closed.activeKey, conversationTabKey(draft));
  });

  it("closes a file tab like any other tab and picks the adjacent survivor", () => {
    const file = externalFile();
    const tab = fileTab("s1", file);
    const session = { kind: "session", sessionId: "s1" };
    const state = { tabs: [session, tab], activeKey: conversationTabKey(tab) };
    const closed = closeConversationTab(state, conversationTabKey(tab));
    assert.deepEqual(closed, { tabs: [session], activeKey: conversationTabKey(session) });
  });

  it("disambiguates external files with the same basename by unique parent suffix", () => {
    const labels = disambiguateExternalFileLabels([
      { path: "/Users/me/skills/a/run.py", title: "run.py" },
      { path: "/Users/me/scripts/b/run.py", title: "run.py" },
      { path: "/Users/me/skills/a/unique.md", title: "unique.md" },
      { path: "/one/x/README.md", title: "README.md" },
      { path: "/two/x/README.md", title: "README.md" },
      { path: "/root.md", title: "root.md" },
      { path: "/nested/deep/root.md", title: "root.md" },
    ]);
    assert.equal(labels.get("/Users/me/skills/a/run.py"), "a");
    assert.equal(labels.get("/Users/me/scripts/b/run.py"), "b");
    assert.equal(labels.has("/Users/me/skills/a/unique.md"), false);
    assert.equal(labels.get("/one/x/README.md"), "one/x");
    assert.equal(labels.get("/two/x/README.md"), "two/x");
    assert.equal(labels.get("/root.md"), "./");
    assert.equal(labels.get("/nested/deep/root.md"), "deep");
  });

  it("falls back to the path basename when an external file has no title", () => {
    assert.equal(externalFileTabTitle({ path: "/a/b/SKILL.md", title: "SKILL.md" }), "SKILL.md");
    assert.equal(externalFileTabTitle({ path: "/a/b/SKILL.md", title: "" }), "SKILL.md");
  });
});
