import assert from "node:assert/strict";
import { test } from "node:test";
import { latestWorkRecord, mergeWorkSnapshot } from "../src/lib/workSnapshot.ts";

const waiting = {
  todos: [{
    id: "todo",
    status: "needs_me",
    needsMeReason: "部署到 PPE",
    updatedAt: "2026-12-01T08:00:00Z",
  }],
  sessions: [{
    id: "session",
    todoId: "todo",
    pendingApproval: { id: "approval-1" },
    updatedAt: "2026-12-01T08:00:00.000001Z",
  }],
};

const approved = {
  todos: [{
    ...waiting.todos[0],
    status: "in_progress",
    needsMeReason: null,
    updatedAt: "2026-12-01T08:00:00.000002001Z",
  }],
  sessions: [{
    ...waiting.sessions[0],
    pendingApproval: null,
    updatedAt: "2026-12-01T08:00:00.000002Z",
  }],
};

test("a stale bootstrap response after approval events cannot restore the queue entry", () => {
  const current = {
    todos: [latestWorkRecord(waiting.todos[0], approved.todos[0])],
    sessions: [latestWorkRecord(waiting.sessions[0], approved.sessions[0])],
  };
  assert.deepEqual(mergeWorkSnapshot(current, waiting), approved);
});

test("a stale event or session history response cannot undo a fresh snapshot", () => {
  const current = mergeWorkSnapshot(waiting, approved);
  assert.deepEqual(current, approved);
  assert.equal(latestWorkRecord(current.todos[0], waiting.todos[0]), approved.todos[0]);
  assert.equal(latestWorkRecord(current.sessions[0], waiting.sessions[0]), approved.sessions[0]);
});

test("a snapshot advances the Todo when its session update already arrived", () => {
  const current = { ...waiting, sessions: approved.sessions };
  const incoming = { ...approved, sessions: waiting.sessions };
  assert.deepEqual(mergeWorkSnapshot(current, incoming), approved);
});

test("a later approval request can put the Todo back in the queue", () => {
  const nextApproval = {
    todos: [{ ...waiting.todos[0], updatedAt: "2026-12-01T08:00:01Z" }],
    sessions: [{
      ...waiting.sessions[0],
      pendingApproval: { id: "approval-2" },
      updatedAt: "2026-12-01T08:00:01Z",
    }],
  };
  assert.deepEqual(mergeWorkSnapshot(approved, nextApproval), nextApproval);
});

test("late snapshots cannot make a viewed result unread again", () => {
  const todo = { ...approved.todos[0], status: "done", completedAt: approved.todos[0].updatedAt, completionUnread: true };
  const session = { ...approved.sessions[0], eventCount: 12, unread: true };
  const read = { todos: [{ ...todo, completionUnread: false }], sessions: [{ ...session, unread: false }] };
  assert.deepEqual(mergeWorkSnapshot(read, { todos: [todo], sessions: [session] }), read);
  const next = {
    todos: [{ ...todo, updatedAt: "2026-12-01T09:00:00Z", completedAt: "2026-12-01T09:00:00Z" }],
    sessions: [{ ...session, eventCount: 18 }],
  };
  assert.deepEqual(mergeWorkSnapshot(read, next), next);
});
