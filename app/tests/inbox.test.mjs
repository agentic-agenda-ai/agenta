import assert from "node:assert/strict";
import { test } from "node:test";
import { compareInboxItems, inboxSection } from "../src/lib/inbox.ts";

const item = (status, extras = {}) => ({
  status, archived: false, todoId: null, source: { kind: "manual" }, ...extras,
});

test("reading an item leaves it pending, including reminders for existing Todos", () => {
  assert.equal(inboxSection(item("unread")), "pending");
  assert.equal(inboxSection(item("read")), "pending");
  const reminder = { source: { kind: "schedule" }, todoId: "todo" };
  assert.equal(inboxSection(item("read", reminder)), "pending");
  assert.equal(inboxSection(item("snoozed", reminder)), "snoozed");
  assert.equal(inboxSection(item("converted", reminder)), "processed");
  assert.equal(inboxSection(item("replied")), "processed");
  assert.equal(inboxSection(item("replied", { archived: true })), "archive");
  assert.equal(inboxSection(item("archived")), "archive");
});

test("snoozed messages show the next wake first and legacy undated rows last", () => {
  const legacy = item("snoozed", { receivedAt: "2026-12-04T05:00:00Z" });
  const soon = item("snoozed", { receivedAt: "2026-12-04T04:00:00Z", snoozeUntil: "2026-12-05T08:00:00+08:00" });
  const later = item("snoozed", { receivedAt: "2026-12-04T04:30:00Z", snoozeUntil: "2026-12-05T01:00:00Z" });
  assert.deepEqual([legacy, later, soon].sort((a, b) => compareInboxItems(a, b, "snoozed")), [soon, later, legacy]);
  assert.deepEqual([soon, later, legacy].sort((a, b) => compareInboxItems(a, b, "messages")), [legacy, later, soon]);
});

test("message ordering compares instants across timestamp precision", () => {
  const first = item("read", { receivedAt: "2026-12-04T05:00:00Z" });
  const second = item("read", { receivedAt: "2026-12-04T05:00:00.050Z" });
  assert.deepEqual([first, second].sort((a, b) => compareInboxItems(a, b, "pending")), [second, first]);
});
