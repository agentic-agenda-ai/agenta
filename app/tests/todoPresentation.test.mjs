import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

const vite = await createServer({
  root: fileURLToPath(new URL("../", import.meta.url)),
  appType: "custom",
  configFile: false,
  optimizeDeps: { noDiscovery: true },
  server: { middlewareMode: true, ws: false, watch: null },
  plugins: [{
    name: "todo-presentation-test-preferences",
    enforce: "pre",
    resolveId: (id) => id === "./preferences" ? "\0test-language" : undefined,
    load: (id) => id === "\0test-language" ? 'export const interfaceLanguage = () => "zh-CN"' : undefined,
  }],
});
const { todoDeleteConfirmation, todoRowContext } = await vite.ssrLoadModule("/src/lib/todoPresentation.ts")
  .finally(() => vite.close());

test("deleting a Todo confirms archived sessions keep their history", () => {
  const key = "删除 Todo「{0}」？关联的定时跟进和记忆也会清理，会话将归档并保留历史。";
  assert.equal(
    todoDeleteConfirmation("  Midnight deadline  "),
    "删除 Todo「Midnight deadline」？关联的定时跟进和记忆也会清理，会话将归档并保留历史。",
  );
  const en = JSON.parse(readFileSync(new URL("../src/lib/messages.en.json", import.meta.url), "utf8"));
  assert.equal(
    en[key],
    "Delete Todo “{0}”? Linked follow-up routines and Todo memories will be removed, and sessions will be archived with their history kept.",
  );
});

test("Todo row activity uses the session fallback chain without trusting invalid timestamps", () => {
  const todo = {
    id: "todo", title: "Todo", status: "ready", updatedAt: "2026-12-15T08:00:00Z",
    groupId: null, assigneeAgentId: null,
  };
  const legacySession = {
    id: "legacy", todoId: "todo", status: "waiting_input", createdAt: "2026-12-15T07:00:00Z",
    updatedAt: "2026-12-15T16:00:00Z", lastEventAt: "2026-12-15T11:00:00Z", lastTurnAt: "not-a-date",
  };
  const context = todoRowContext({ agents: [], groups: [], sessions: [legacySession], pendingActions: [] });
  assert.equal(context(todo).activityAt, "2026-12-15T11:00:00Z");
});
